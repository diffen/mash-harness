import { useEffect, useState, type ReactNode, type Ref } from "react";
import { UserPlus, X } from "lucide-react";
import { useStore } from "../store";
import { providerHint, providerOption } from "../lib/providers";
import type { Catalog, EffortOptions, Role, RoleChoice } from "../lib/types";
import { Button, Field, IconButton, Select, roleName } from "./ui";

const ASK_EFFORTS = new Set(["grok", "antigravity", "opencode"]);
const CUSTOM = "__custom__";

function catalogEfforts(catalog: Catalog, model: string | null): EffortOptions | null {
  const value = model ?? catalog.default;
  if (value == null) return null;
  if (catalog.efforts[value]) return catalog.efforts[value];
  for (const [alias, resolved] of Object.entries(catalog.resolved || {})) {
    if (resolved === value && catalog.efforts[alias]) return catalog.efforts[alias];
  }
  return null;
}

// With `onRemove`, the box has an X button in its top-right corner that
// removes the role. Then the caller shows `AddRole` in place of the box.
export function RolePicker({
  role,
  label,
  value,
  onChange,
  onRemove,
  providerRef,
  workspace,
  disabled,
  children,
}: {
  role: Role;
  label?: string;
  value: RoleChoice;
  onChange: (v: RoleChoice) => void;
  onRemove?: () => void;
  // The provider list, for a caller that moves the focus to the box.
  providerRef?: Ref<HTMLSelectElement>;
  workspace: string;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const heading = label ?? roleName(role);
  const providers = useStore((s) => s.providers);
  const loadCatalog = useStore((s) => s.catalog);
  const loadEfforts = useStore((s) => s.effortOptions);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [efforts, setEfforts] = useState<EffortOptions | null>(null);
  const [loading, setLoading] = useState(false);
  const [custom, setCustom] = useState(false);

  useEffect(() => {
    setCatalog(null);
    if (!value.provider) return;
    let live = true;
    setLoading(true);
    loadCatalog(value.provider, workspace)
      .then((c) => live && setCatalog(c))
      .catch((e) => live && setCatalog({ default: null, choices: [], efforts: {}, error: e.message }))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [value.provider, workspace, loadCatalog]);

  useEffect(() => {
    setEfforts(null);
    if (!catalog || !value.provider) return;
    const known = catalogEfforts(catalog, value.model);
    if (known || !ASK_EFFORTS.has(value.provider)) {
      setEfforts(known ?? { levels: null, default: null, reason: "The provider did not report effort choices for this model." });
      return;
    }
    let live = true;
    loadEfforts(value.provider, workspace, value.model)
      .then((e) => live && setEfforts(e))
      .catch((e) => live && setEfforts({ levels: null, default: null, reason: `Cannot read effort choices: ${(e as Error).message}` }));
    return () => {
      live = false;
    };
  }, [catalog, value.provider, value.model, workspace, loadEfforts]);

  const providerList = providers ?? [];
  const known = catalog?.choices.some((c) => c.value === value.model);
  const modelSelect = custom || (value.model && catalog && !known && catalog.choices.length === 0) ? CUSTOM : value.model ?? "";

  return (
    <fieldset className={`role-${role} min-w-0 rounded-lg border border-line bg-panel p-3`} disabled={disabled}>
      <legend className="sr-only">{heading}</legend>
      <div className="mb-2 flex items-center gap-2">
        <span className="h-3 w-1 rounded-full bg-(--role)" aria-hidden />
        <span className="font-bold text-(--role)">{heading}</span>
        {onRemove && (
          <IconButton type="button" label={`Remove ${heading.toLowerCase()}`} className="-my-1 -mr-1 ml-auto disabled:cursor-not-allowed disabled:opacity-45" onClick={onRemove}>
            <X size={15} aria-hidden />
          </IconButton>
        )}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1.4fr_1fr]">
        <Field label="Provider" hint={providerHint(providerList, value.provider)}>
          <Select
            ref={providerRef}
            value={value.provider ?? ""}
            onChange={(e) => {
              setCustom(false);
              onChange({ provider: e.target.value || null, model: null, effort: null });
            }}
          >
            <option value="">Select a provider</option>
            {providerList.map((p) => {
              const option = providerOption(p);
              return (
                <option key={option.value} value={option.value} disabled={option.disabled}>
                  {option.label}
                </option>
              );
            })}
            {value.provider && !providerList.some((p) => p.provider === value.provider) && (
              <option value={value.provider}>{value.provider}</option>
            )}
          </Select>
        </Field>
        <Field
          label="Model"
          hint={loading ? "Reading models from the provider..." : catalog?.error ? `Cannot read models: ${catalog.error}` : undefined}
        >
          {modelSelect === CUSTOM ? (
            <div className="flex gap-1">
              <input
                className="w-full min-w-0 rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-[12px]"
                placeholder="Model ID"
                value={value.model ?? ""}
                autoFocus={custom}
                onChange={(e) => onChange({ ...value, model: e.target.value || null, effort: null })}
              />
              <button
                type="button"
                className="shrink-0 rounded-md px-2 text-[12px] text-muted hover:bg-sunk"
                onClick={() => {
                  setCustom(false);
                  onChange({ ...value, model: null, effort: null });
                }}
              >
                Use default
              </button>
            </div>
          ) : (
            <Select
              value={modelSelect}
              disabled={!value.provider || loading}
              onChange={(e) => {
                if (e.target.value === CUSTOM) {
                  setCustom(true);
                  onChange({ ...value, model: null, effort: null });
                } else onChange({ ...value, model: e.target.value || null, effort: null });
              }}
            >
              <option value="">Provider default ({catalog?.default || "model unknown"})</option>
              {catalog?.choices.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
              {value.model && catalog && !known && <option value={value.model}>Keep current model: {value.model}</option>}
              {catalog && catalog.choices.length === 0 && <option value={CUSTOM}>Enter a model ID...</option>}
            </Select>
          )}
        </Field>
        <Field label="Reasoning effort" hint={efforts && efforts.levels === null && value.provider ? efforts.reason : undefined}>
          <Select
            value={value.effort ?? ""}
            disabled={!efforts || !efforts.levels || efforts.levels.length === 0}
            onChange={(e) => onChange({ ...value, effort: e.target.value || null })}
          >
            {efforts?.levels?.length === 0 ? (
              <option value="">Not supported for this model</option>
            ) : (
              <option value="">Provider default ({efforts?.default || "effort unknown"})</option>
            )}
            {efforts?.levels?.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {children && <div className="mt-2">{children}</div>}
    </fieldset>
  );
}

// The place of a removed role box: a note and a button that adds the role again.
export function AddRole({
  role,
  label,
  note,
  onAdd,
  disabled,
  buttonRef,
}: {
  role: Role;
  label: string;
  note: string;
  onAdd: () => void;
  disabled?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <div className={`role-${role} flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-dashed border-line px-3 py-2.5`}>
      <span className="min-w-0 flex-1 text-[13px] text-muted">{note}</span>
      <Button ref={buttonRef} type="button" disabled={disabled} onClick={onAdd}>
        <UserPlus size={14} aria-hidden /> {label}
      </Button>
    </div>
  );
}
