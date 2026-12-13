// AudioWorklet processor that copies mono PCM frames to the main thread for WAV encoding.
class MashPcmRecorderProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}

registerProcessor("mash-pcm-recorder", MashPcmRecorderProcessor);
