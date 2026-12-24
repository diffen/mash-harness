import { useEffect, useRef, useState, type ReactNode } from "react";
import { ShieldQuestion, MessageCircleQuestion, Square } from "lucide-react";
import { call } from "../lib/backend";
import { useStore } from "../store";
import { parseRaw, rawAnswer, type Answer } from "../lib/answers";
import type { QuestionItem, RequestEvent, Role } from "../lib/types";
import { DictateButton } from "./DictateButton";
import { Button, roleName } from "./ui";

const NEGATIVE = /\b(deny|reject|decline|cancel|abort|no)\b/i;

function useAnswer(conversation: string, request: RequestEvent) {
  const command_token = useStore((s) => s.workers[conversation]?.command_token);
  const setToast = useStore((s) => s.setToast);
  const [sending, setSending] = useState(false);
  useEffect(() => setSending(false), [request.id]);
  return {
    sending,
    send: async (value: Record<string, unknown>) => {
      setSending(true);
      try {
        await call("conversation.answer", { id: conversation, request_id: request.id, command_token, value });
      } catch (e) {
        setSending(false);
        setToast((e as Error).message);
      }
    },
  };
}

type FrameProps = { role: Role | null; icon: ReactNode; title: string; children: ReactNode; actions: ReactNode };

function Frame({ role, icon, title, children, actions }: FrameProps) {
  return (
    <div className={`${role ? `role-${role}` : "role-implementer"} border-t-[3px] border-(--role) bg-panel`}>
      <div className="mx-auto max-w-[900px] px-8 py-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-(--role)">{icon}</span>
            <h2 className="min-w-0 text-[15px] font-bold">{title}</h2>
          </div>
          {actions}
        </div>
        {children}
      </div>
    </div>
  );
}

function QuestionField({
  item,
  index,
  value,
  onChange,
  form,
  disabled,
  onDictatingChange,
}: {
  item: QuestionItem;
  index: number;
  value: Answer;
  onChange: (a: Answer) => void;
  form: boolean;
  disabled?: boolean;
  onDictatingChange?: (busy: boolean) => void;
}) {
  const freeText = form ? item.other || item.options.length === 0 : true;
  const name = `q-${index}`;
  const textInput = useRef<HTMLInputElement>(null);
  return (
    <fieldset className="mb-4">
      {item.header && <legend className="mb-0.5 text-[12px] font-medium text-muted">{item.header}</legend>}
      <p className="mb-2 font-medium whitespace-pre-wrap">{item.text}</p>
      <div className="flex flex-col gap-1">
        {item.options.map((option, i) => {
          const checked = value.selected.includes(i);
          return (
            <label key={i} className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 ${checked ? "border-(--role) bg-(--role-soft)" : "border-line hover:bg-sunk"}`}>
              <input
                type={item.multi ? "checkbox" : "radio"}
                name={name}
                className="mt-[3px] accent-(--role)"
                checked={checked}
                onChange={() => {
                  const selected = item.multi ? (checked ? value.selected.filter((s) => s !== i) : [...value.selected, i].sort((a, b) => a - b)) : [i];
                  onChange({ selected, text: item.multi ? value.text : "" });
                }}
              />
              <span className="whitespace-pre-wrap">{option}</span>
            </label>
          );
        })}
      </div>
      {freeText && (
        <div className="mt-2 flex items-center gap-1.5">
          <input
            ref={textInput}
            className="min-w-0 flex-1 rounded-md border border-line bg-panel px-3 py-2"
            placeholder={item.options.length ? (item.other_adds && item.multi ? "Add your own answer" : "Or type your own answer") : "Type your answer"}
            value={value.text}
            disabled={disabled}
            onChange={(e) => onChange({ selected: e.target.value && !item.multi ? [] : value.selected, text: e.target.value })}
          />
          <DictateButton
            inputRef={textInput}
            value={value.text}
            disabled={disabled}
            onBusyChange={onDictatingChange}
            onChange={(nextText) => onChange({ selected: nextText && !item.multi ? [] : value.selected, text: nextText })}
          />
        </div>
      )}
      {item.error && <p className="mt-1 text-[13px] text-block">{item.error}</p>}
    </fieldset>
  );
}

export function RequestPanel({ conversation, request, findingsControl, onStop, speaker }: {
  conversation: string;
  request: RequestEvent;
  findingsControl: ReactNode;
  onStop?: () => void;
  speaker?: string;
}) {
  const { send, sending } = useAnswer(conversation, request);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [text, setText] = useState("");
  const [dictatingCount, setDictatingCount] = useState(0);
  const askInput = useRef<HTMLInputElement>(null);
  const onDictatingChange = (busy: boolean) => setDictatingCount((n) => Math.max(0, n + (busy ? 1 : -1)));
  const dictating = dictatingCount > 0;

  useEffect(() => {
    setText("");
    // After a validation error, mash sends the question again with the previous answers.
    if (request.kind === "questions") setAnswers(request.items.map((item) => parseRaw(item, item.value || "")));
  }, [request]);

  const actions = (findingsControl || onStop) && (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
      {findingsControl}
      {onStop && (
        <Button onClick={onStop} title="Stop the turn. Mash does not send an answer.">
          <Square size={12} fill="currentColor" /> Stop turn
        </Button>
      )}
    </div>
  );

  const requester = speaker ?? ("role" in request ? `${roleName(request.role)} (${request.provider})` : "");
  if (request.kind === "permission") {
    const lines = [...request.lines];
    if (lines[0]?.startsWith("Permission: ")) lines[0] = lines[0].split("\n").slice(1).join("\n");
    return (
      <Frame role={request.role} icon={<ShieldQuestion size={18} />} title={`${requester} asks for permission`} actions={actions}>
        <pre className="mb-3 max-h-[34vh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunk px-3 py-2 font-mono text-[12px] leading-relaxed">{lines.filter(Boolean).join("\n")}</pre>
        <div className="flex flex-wrap items-center gap-2">
          {request.choices.map((label, index) => (
            <Button key={index} variant={NEGATIVE.test(label) ? "quiet" : "role"} disabled={sending} onClick={() => send({ index })}>
              {label}
            </Button>
          ))}
          <button className="ml-auto text-[13px] text-wait hover:underline disabled:opacity-50" disabled={sending} onClick={() => send({ yolo: true })}>
            Approve this and all later actions (YOLO)
          </button>
        </div>
      </Frame>
    );
  }

  if (request.kind === "questions") {
    const ready = answers.length === request.items.length;
    const complete = ready && (request.form || answers.every((a) => a.selected.length > 0 || a.text.trim()));
    const submit = () => send({ answers: request.items.map((item, i) => rawAnswer(item, answers[i], request.form)) });
    return (
      <Frame role={request.role} icon={<MessageCircleQuestion size={18} />} title={`${requester} has a question`} actions={actions}>
        <div className="max-h-[50vh] overflow-y-auto pr-1">
          {request.message && <p className="mb-3 whitespace-pre-wrap text-muted">{request.message.split("\n").slice(request.form ? 1 : 0).join("\n")}</p>}
          {ready &&
            request.items.map((item, i) => (
              <QuestionField
                key={i}
                item={item}
                index={i}
                form={request.form}
                disabled={sending}
                onDictatingChange={onDictatingChange}
                value={answers[i]}
                onChange={(a) => setAnswers(answers.map((old, j) => (j === i ? a : old)))}
              />
            ))}
        </div>
        <div className="flex gap-2">
          <Button variant="role" disabled={sending || dictating || !complete} onClick={submit}>
            Send answers
          </Button>
          {request.form && (
            <>
              <Button disabled={sending} onClick={() => send({ action: "decline" })}>
                Decline
              </Button>
              <Button disabled={sending} onClick={() => send({ action: "cancel" })}>
                Cancel form
              </Button>
            </>
          )}
        </div>
      </Frame>
    );
  }

  if (request.kind === "choose") {
    return (
      <Frame role={null} icon={<MessageCircleQuestion size={18} />} title={request.prompt.split("\n")[0]} actions={actions}>
        {request.prompt.includes("\n") && <p className="mb-3 whitespace-pre-wrap font-mono text-[12px] text-muted">{request.prompt.split("\n").slice(1).join("\n")}</p>}
        <div className="flex flex-wrap gap-2">
          {request.choices.map((label, index) => (
            <Button key={index} variant={index === 0 ? "primary" : "quiet"} disabled={sending} onClick={() => send({ index })}>
              {label}
            </Button>
          ))}
          {request.cancel && (
            <Button disabled={sending} onClick={() => send({ index: null })}>
              Cancel
            </Button>
          )}
        </div>
      </Frame>
    );
  }

  return (
    <Frame role={null} icon={<MessageCircleQuestion size={18} />} title={request.prompt.replace(/[:>\s]+$/, "") || "Enter a value"} actions={actions}>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (sending || dictating) return;
          send({ text });
        }}
      >
        <input
          ref={askInput}
          autoFocus
          disabled={sending}
          className="min-w-0 flex-1 rounded-md border border-line bg-panel px-3 py-2"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <DictateButton inputRef={askInput} value={text} onChange={setText} disabled={sending} onBusyChange={onDictatingChange} />
        <Button type="submit" variant="primary" disabled={sending || dictating}>
          Send
        </Button>
      </form>
    </Frame>
  );
}
