import zh from '../locales/zh-CN.ui.json';
import en from '../locales/en.ui.json';

export const t: typeof zh = document.documentElement.lang === 'en' ? en : zh;

// Transfer edits only on an explicit language change, never through the URL.
// Consume the draft once, in this tab, without running the user's code.
interface Draft {
  id: string;
  source?: string;
}

const draftKey = `script-vm-next:${import.meta.env.BASE_URL}:language-switch`;

export function takeDraft(): Draft | undefined {
  try {
    const value = sessionStorage.getItem(draftKey);
    if (!value) return;
    sessionStorage.removeItem(draftKey);
    const draft = JSON.parse(value);
    if (draft.language === document.documentElement.lang && typeof draft.id === 'string' &&
        (draft.source === undefined || typeof draft.source === 'string')) return draft;
  } catch {
    // Storage may be disabled. The language links still work.
  }
}

export function enableLanguageSwitch(getDraft: () => Draft): void {
  const link = document.querySelector<HTMLAnchorElement>('#language-switch')!;
  link.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const draft = getDraft();
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({ ...draft, language: link.hreflang }));
    } catch {
      if (draft.source !== undefined && !window.confirm(t.switchBlocked)) event.preventDefault();
    }
  });
}
