// The unsent text of each chat composer, by conversation. It stays when the
// user opens another task. It does not stay after a reload. Mash removes it
// when the chat gets a reviewer or is deleted. No runtime imports.

const texts = new Map<string, string>();

export function composerText(id: string): string {
  return texts.get(id) ?? "";
}

export function setComposerText(id: string, text: string) {
  if (text) texts.set(id, text);
  else texts.delete(id);
}

export function forgetComposerText(id: string) {
  texts.delete(id);
}
