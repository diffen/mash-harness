#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef void (*MashSpeechResultCallback)(
    uint64_t session_id,
    const char *text,
    bool is_final,
    uint32_t segment_count,
    double first_timestamp,
    double last_end_timestamp,
    bool has_finalized_signal
);
typedef void (*MashSpeechErrorCallback)(uint64_t session_id, const char *error);

typedef struct {
    bool ok;
    bool on_device;
    char *error;
} MashAppleSpeechStreamStartResult;

typedef struct {
    char *text;
    char *error;
    char *model;
} MashAppleSpeechResult;

static char *mash_dup_cstr(const char *s) {
    if (s == NULL) {
        return NULL;
    }
    return strdup(s);
}

static char *mash_dup_nsstring(NSString *s) {
    if (s == nil) {
        return NULL;
    }
    const char *utf8 = [s UTF8String];
    return utf8 ? strdup(utf8) : NULL;
}

static NSString *mash_format_speech_error(NSError *error) {
    if ([error.domain isEqualToString:@"kAFAssistantErrorDomain"] &&
        (error.code == 1101 || error.code == 203 || error.code == 1700)) {
        return [NSString stringWithFormat:
            @"Apple Speech Recognition failed (%@). Check System Settings > Privacy & Security > Speech Recognition and Keyboard > Dictation.",
            error.localizedDescription ?: @"service unavailable"];
    }
    return [NSString stringWithFormat:
        @"Apple Speech Recognition failed: %@",
        error.localizedDescription ?: @"unknown error"];
}

// Check or request Speech Recognition authorization and return an available
// recognizer. Returns nil and writes a user-facing error message on failure.
static SFSpeechRecognizer *mash_acquire_recognizer(char **out_error) {
    __block SFSpeechRecognizerAuthorizationStatus authStatus = [SFSpeechRecognizer authorizationStatus];
    if (authStatus == SFSpeechRecognizerAuthorizationStatusNotDetermined) {
        dispatch_semaphore_t authSem = dispatch_semaphore_create(0);
        [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
            authStatus = status;
            dispatch_semaphore_signal(authSem);
        }];
        dispatch_time_t authDeadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)60 * NSEC_PER_SEC);
        if (dispatch_semaphore_wait(authSem, authDeadline) != 0) {
            *out_error = mash_dup_cstr("The macOS speech recognition permission request timed out.");
            return nil;
        }
    }

    if (authStatus == SFSpeechRecognizerAuthorizationStatusDenied) {
        *out_error = mash_dup_cstr(
            "Speech recognition access was denied. Allow speech recognition for mash in System Settings > Privacy & Security > Speech Recognition."
        );
        return nil;
    }
    if (authStatus == SFSpeechRecognizerAuthorizationStatusRestricted) {
        *out_error = mash_dup_cstr("Apple Speech Recognition is restricted on this Mac.");
        return nil;
    }
    if (authStatus != SFSpeechRecognizerAuthorizationStatusAuthorized) {
        *out_error = mash_dup_cstr("Apple Speech Recognition permission was not granted.");
        return nil;
    }

    SFSpeechRecognizer *recognizer = [[SFSpeechRecognizer alloc] init];
    if (recognizer == nil) {
        *out_error = mash_dup_cstr("Apple Speech Recognition is not available for the current system language.");
        return nil;
    }
    if (!recognizer.isAvailable) {
        *out_error = mash_dup_cstr("Apple Speech Recognition is not currently available.");
        return nil;
    }
    return recognizer;
}

// Check or request macOS Microphone authorization before opening AVAudioEngine.
static BOOL mash_request_microphone_access(char **out_error) {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status == AVAuthorizationStatusNotDetermined) {
        __block BOOL granted = NO;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL ok) {
            granted = ok;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)60 * NSEC_PER_SEC);
        if (dispatch_semaphore_wait(sem, deadline) != 0) {
            *out_error = mash_dup_cstr("The macOS microphone permission request timed out.");
            return NO;
        }
        status = granted ? AVAuthorizationStatusAuthorized : AVAuthorizationStatusDenied;
    }

    if (status == AVAuthorizationStatusDenied) {
        *out_error = mash_dup_cstr(
            "Microphone access was denied. Allow microphone access for mash in System Settings > Privacy & Security > Microphone."
        );
        return NO;
    }
    if (status == AVAuthorizationStatusRestricted) {
        *out_error = mash_dup_cstr("Microphone access is restricted on this Mac.");
        return NO;
    }
    if (status != AVAuthorizationStatusAuthorized) {
        *out_error = mash_dup_cstr("Microphone permission was not granted.");
        return NO;
    }
    return YES;
}

@interface MashAppleSpeechStream : NSObject
@property (nonatomic) uint64_t sessionId;
@property (nonatomic, strong) NSObject *lock;
@property (nonatomic, strong) AVAudioEngine *engine;
@property (nonatomic, strong) SFSpeechRecognizer *recognizer;
@property (nonatomic, strong) NSOperationQueue *queue;
@property (nonatomic, strong) SFSpeechAudioBufferRecognitionRequest *request;
@property (nonatomic, strong) SFSpeechRecognitionTask *task;
@property (nonatomic, strong) dispatch_semaphore_t doneSem;
@property (nonatomic) BOOL onDevice;
@property (nonatomic) BOOL tapInstalled;
@property (nonatomic) BOOL stopping;
@property (nonatomic) BOOL cancelled;
@property (nonatomic) BOOL finished;
@property (nonatomic) BOOL hasAnyText;
@property (nonatomic, copy) NSString *finalError;
@end

@implementation MashAppleSpeechStream
@end

static NSObject *mash_global_lock(void) {
    static NSObject *lock = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        lock = [[NSObject alloc] init];
    });
    return lock;
}

static MashAppleSpeechStream *g_active_stream = nil;

static void mash_teardown_engine_locked(MashAppleSpeechStream *stream) {
    if (stream.engine == nil) {
        return;
    }
    if (stream.tapInstalled) {
        @try {
            [stream.engine.inputNode removeTapOnBus:0];
        } @catch (NSException *ignored) {
            (void)ignored;
        }
        stream.tapInstalled = NO;
    }
    if (stream.engine.isRunning) {
        [stream.engine stop];
    }
    [stream.engine reset];
    stream.engine = nil;
}

static void mash_cancel_stream_instance(MashAppleSpeechStream *stream) {
    if (stream == nil) {
        return;
    }
    SFSpeechAudioBufferRecognitionRequest *request = nil;
    SFSpeechRecognitionTask *task = nil;
    dispatch_semaphore_t doneSem = nil;
    @synchronized(stream.lock) {
        stream.cancelled = YES;
        stream.stopping = YES;
        BOOL shouldSignal = !stream.finished;
        stream.finished = YES;
        mash_teardown_engine_locked(stream);
        request = stream.request;
        task = stream.task;
        if (shouldSignal) {
            doneSem = stream.doneSem;
        }
    }
    if (request != nil) {
        [request endAudio];
    }
    if (task != nil) {
        [task cancel];
    }
    if (doneSem != nil) {
        dispatch_semaphore_signal(doneSem);
    }
}

void mash_apple_speech_stream_cancel(uint64_t session_id) {
    @autoreleasepool {
        MashAppleSpeechStream *target = nil;
        @synchronized(mash_global_lock()) {
            if (g_active_stream != nil && (session_id == 0 || g_active_stream.sessionId == session_id)) {
                target = g_active_stream;
                g_active_stream = nil;
            }
        }
        mash_cancel_stream_instance(target);
    }
}

MashAppleSpeechStreamStartResult mash_apple_speech_stream_start(
    uint64_t session_id,
    MashSpeechResultCallback on_result,
    MashSpeechErrorCallback on_error
) {
    @autoreleasepool {
        // Cancel any previously active stream first so the microphone is free.
        mash_apple_speech_stream_cancel(0);

        char *error = NULL;
        SFSpeechRecognizer *recognizer = mash_acquire_recognizer(&error);
        if (recognizer == nil) {
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                error ? error : mash_dup_cstr("Apple Speech Recognition is unavailable."),
            };
            return res;
        }

        if (!mash_request_microphone_access(&error)) {
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                error ? error : mash_dup_cstr("Microphone permission was not granted."),
            };
            return res;
        }

        NSOperationQueue *queue = [[NSOperationQueue alloc] init];
        queue.maxConcurrentOperationCount = 1;
        recognizer.queue = queue;

        SFSpeechAudioBufferRecognitionRequest *request = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
        request.shouldReportPartialResults = YES;
        request.taskHint = SFSpeechRecognitionTaskHintDictation;
        if (@available(macOS 13.0, *)) {
            request.addsPunctuation = YES;
        }

        BOOL onDevice = recognizer.supportsOnDeviceRecognition;
        if (onDevice) {
            request.requiresOnDeviceRecognition = YES;
        }

        AVAudioEngine *engine = [[AVAudioEngine alloc] init];
        AVAudioInputNode *inputNode = engine.inputNode;
        AVAudioFormat *inputFormat = [inputNode outputFormatForBus:0];
        if (inputFormat == nil || inputFormat.sampleRate <= 0.0 || inputFormat.channelCount == 0) {
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                mash_dup_cstr("No microphone input is available."),
            };
            return res;
        }

        MashAppleSpeechStream *stream = [[MashAppleSpeechStream alloc] init];
        stream.sessionId = session_id;
        stream.lock = [[NSObject alloc] init];
        stream.engine = engine;
        stream.recognizer = recognizer;
        stream.queue = queue;
        stream.request = request;
        stream.doneSem = dispatch_semaphore_create(0);
        stream.onDevice = onDevice;

        dispatch_semaphore_t firstBufferSem = dispatch_semaphore_create(0);
        __block BOOL gotFirstBuffer = NO;

        @synchronized(mash_global_lock()) {
            g_active_stream = stream;
        }

        __weak MashAppleSpeechStream *weakStream = stream;
        AVAudioNodeTapBlock tapBlock = ^(AVAudioPCMBuffer * _Nonnull buffer, AVAudioTime * _Nonnull when) {
            (void)when;
            MashAppleSpeechStream *strongStream = weakStream;
            if (strongStream == nil) {
                return;
            }
            BOOL active = NO;
            BOOL signalFirst = NO;
            @synchronized(strongStream.lock) {
                active = !strongStream.stopping && !strongStream.cancelled;
                if (active && !gotFirstBuffer && buffer.frameLength > 0) {
                    gotFirstBuffer = YES;
                    signalFirst = YES;
                }
            }
            if (active && buffer.frameLength > 0) {
                [request appendAudioPCMBuffer:buffer];
            }
            if (signalFirst) {
                dispatch_semaphore_signal(firstBufferSem);
            }
        };

        BOOL tapOk = NO;
        NSString *tapErrorMessage = nil;
        if (@available(macOS 27.0, *)) {
            NSError *tapErr = nil;
            tapOk = [inputNode installTapOnBus:0
                                    bufferSize:1024
                                        format:inputFormat
                                         error:&tapErr
                                         block:tapBlock];
            if (!tapOk) {
                tapErrorMessage = [NSString stringWithFormat:
                    @"Cannot attach microphone audio tap: %@",
                    tapErr.localizedDescription ?: @"unknown error"];
            }
        } else {
            @try {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                [inputNode installTapOnBus:0 bufferSize:1024 format:inputFormat block:tapBlock];
#pragma clang diagnostic pop
                tapOk = YES;
            } @catch (NSException *exc) {
                tapErrorMessage = [NSString stringWithFormat:
                    @"Cannot attach microphone audio tap: %@",
                    exc.reason ?: @"unknown error"];
            }
        }
        if (!tapOk) {
            mash_apple_speech_stream_cancel(session_id);
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                mash_dup_nsstring(tapErrorMessage ?: @"Cannot attach microphone audio tap."),
            };
            return res;
        }
        @synchronized(stream.lock) {
            stream.tapInstalled = YES;
        }

        SFSpeechRecognitionTask *task = [recognizer recognitionTaskWithRequest:request
                                                                 resultHandler:^(SFSpeechRecognitionResult * _Nullable result,
                                                                                 NSError * _Nullable err) {
            MashAppleSpeechStream *strongStream = weakStream;
            if (strongStream == nil) {
                return;
            }

            NSString *resultText = nil;
            BOOL emitFinal = NO;
            uint32_t segmentCount = 0;
            double firstTs = -1.0;
            double lastEndTs = -1.0;
            BOOL hasFinalizedSignal = NO;
            NSString *errorToEmit = nil;
            dispatch_semaphore_t semToSignal = nil;

            @synchronized(strongStream.lock) {
                if (strongStream.cancelled || strongStream.finished) {
                    return;
                }
                if (result != nil) {
                    SFTranscription *best = result.bestTranscription;
                    resultText = best.formattedString ?: @"";
                    if (resultText.length > 0) {
                        strongStream.hasAnyText = YES;
                    }
                    NSArray<SFTranscriptionSegment *> *segments = best.segments;
                    segmentCount = (uint32_t)segments.count;
                    if (segmentCount > 0) {
                        SFTranscriptionSegment *firstSeg = segments.firstObject;
                        SFTranscriptionSegment *lastSeg = segments.lastObject;
                        firstTs = firstSeg.timestamp;
                        lastEndTs = lastSeg.timestamp + lastSeg.duration;
                        BOOL allConfident = YES;
                        for (SFTranscriptionSegment *seg in segments) {
                            if (seg.confidence <= 0.0f) {
                                allConfident = NO;
                                break;
                            }
                        }
                        if (allConfident) {
                            hasFinalizedSignal = YES;
                        }
                    }
                    if (result.speechRecognitionMetadata != nil) {
                        hasFinalizedSignal = YES;
                    }
                    emitFinal = result.isFinal;
                    if (result.isFinal) {
                        mash_teardown_engine_locked(strongStream);
                        strongStream.finished = YES;
                        semToSignal = strongStream.doneSem;
                    }
                } else if (err != nil) {
                    BOOL isNoSpeech = [err.domain isEqualToString:@"kAFAssistantErrorDomain"] && err.code == 1110;
                    if (strongStream.stopping) {
                        if (!strongStream.hasAnyText && !isNoSpeech) {
                            strongStream.finalError = mash_format_speech_error(err);
                        }
                        strongStream.finished = YES;
                        semToSignal = strongStream.doneSem;
                    } else {
                        mash_teardown_engine_locked(strongStream);
                        strongStream.finished = YES;
                        semToSignal = strongStream.doneSem;
                        if (isNoSpeech) {
                            errorToEmit = @"No speech was detected.";
                        } else {
                            strongStream.finalError = mash_format_speech_error(err);
                            errorToEmit = strongStream.finalError;
                        }
                    }
                }
            }

            // Deliver result to Rust accumulator BEFORE signaling doneSem so
            // mash_apple_speech_stream_stop always observes the final update.
            if (resultText != nil && on_result != NULL) {
                const char *utf8 = [resultText UTF8String];
                if (utf8 != NULL) {
                    on_result(
                        session_id,
                        utf8,
                        emitFinal ? true : false,
                        segmentCount,
                        firstTs,
                        lastEndTs,
                        hasFinalizedSignal ? true : false
                    );
                }
            }
            if (errorToEmit != nil && on_error != NULL) {
                const char *utf8 = [errorToEmit UTF8String];
                if (utf8 != NULL) {
                    on_error(session_id, utf8);
                }
            }
            if (semToSignal != nil) {
                dispatch_semaphore_signal(semToSignal);
            }
        }];

        if (task == nil) {
            mash_apple_speech_stream_cancel(session_id);
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                mash_dup_cstr("Cannot start Apple Speech Recognition."),
            };
            return res;
        }

        @synchronized(stream.lock) {
            stream.task = task;
        }

        NSError *startError = nil;
        [engine prepare];
        if (![engine startAndReturnError:&startError]) {
            mash_apple_speech_stream_cancel(session_id);
            NSString *msg = [NSString stringWithFormat:
                @"Cannot start microphone capture: %@",
                startError.localizedDescription ?: @"unknown error"];
            MashAppleSpeechStreamStartResult res = { false, false, mash_dup_nsstring(msg) };
            return res;
        }

        // Wait briefly for the first live audio buffer so the UI indicates
        // recording only after CoreAudio is actively delivering microphone audio.
        dispatch_time_t warmupDeadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1500 * NSEC_PER_MSEC));
        dispatch_semaphore_wait(firstBufferSem, warmupDeadline);

        BOOL wasCancelled = NO;
        @synchronized(stream.lock) {
            wasCancelled = stream.cancelled;
        }
        if (wasCancelled) {
            MashAppleSpeechStreamStartResult res = {
                false,
                false,
                mash_dup_cstr("Recording was cancelled."),
            };
            return res;
        }

        MashAppleSpeechStreamStartResult res = { true, onDevice ? true : false, NULL };
        return res;
    }
}

MashAppleSpeechResult mash_apple_speech_stream_stop(uint64_t session_id, int timeout_seconds) {
    @autoreleasepool {
        MashAppleSpeechStream *stream = nil;
        @synchronized(mash_global_lock()) {
            if (g_active_stream != nil && g_active_stream.sessionId == session_id) {
                stream = g_active_stream;
            }
        }
        if (stream == nil) {
            MashAppleSpeechResult res = { NULL, mash_dup_cstr("No active Apple Speech recording session."), NULL };
            return res;
        }

        BOOL finishedBeforeStop = NO;
        @synchronized(stream.lock) {
            finishedBeforeStop = stream.finished || stream.cancelled;
        }
        if (!finishedBeforeStop) {
            // Capture a brief tail so the last syllable spoken as Stop is clicked reaches the recognizer.
            [NSThread sleepForTimeInterval:0.15];
        }

        SFSpeechAudioBufferRecognitionRequest *request = nil;
        BOOL alreadyFinished = NO;
        BOOL wasCancelled = NO;
        @synchronized(stream.lock) {
            wasCancelled = stream.cancelled;
            alreadyFinished = stream.finished;
            stream.stopping = YES;
            mash_teardown_engine_locked(stream);
            request = stream.request;
        }

        if (request != nil) {
            [request endAudio];
        }

        if (!alreadyFinished && !wasCancelled) {
            int clamped = timeout_seconds > 0 && timeout_seconds <= 60 ? timeout_seconds : 15;
            dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)clamped * NSEC_PER_SEC);
            long waitStatus = dispatch_semaphore_wait(stream.doneSem, deadline);
            if (waitStatus != 0) {
                SFSpeechRecognitionTask *task = nil;
                @synchronized(stream.lock) {
                    stream.finished = YES;
                    task = stream.task;
                }
                if (task != nil) {
                    [task cancel];
                }
            }
        }

        NSString *outError = nil;
        BOOL hasAnyText = NO;
        BOOL onDevice = NO;
        @synchronized(stream.lock) {
            outError = stream.finalError;
            hasAnyText = stream.hasAnyText;
            onDevice = stream.onDevice;
        }

        @synchronized(mash_global_lock()) {
            if (g_active_stream == stream) {
                g_active_stream = nil;
            }
        }

        if (outError != nil && !hasAnyText) {
            MashAppleSpeechResult res = { NULL, mash_dup_nsstring(outError), NULL };
            return res;
        }

        const char *modelName = onDevice ? "Apple Speech (on-device)" : "Apple Speech";
        MashAppleSpeechResult res = {
            mash_dup_cstr(""),
            NULL,
            mash_dup_cstr(modelName),
        };
        return res;
    }
}

void mash_apple_speech_stream_start_free(MashAppleSpeechStreamStartResult result) {
    free(result.error);
}

void mash_apple_speech_free(MashAppleSpeechResult result) {
    free(result.text);
    free(result.error);
    free(result.model);
}
