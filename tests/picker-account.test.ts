import { afterEach, describe, expect, it, vi } from 'vitest';
import { startPicker, stopPicker } from '../src/content/teach/picker';

function pickerShadow(): ShadowRoot | null | undefined {
  const shell = document.querySelector<HTMLElement>('[data-many-ai-usage-picker]');
  return shell?.shadowRoot ?? shell?.querySelector('div')?.shadowRoot;
}

function mockHitTarget(getTarget: () => Element | null): void {
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    writable: true,
    value: () => getTarget(),
  });
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    writable: true,
    value: () => {
      const target = getTarget();
      return target ? [target] : [];
    },
  });
}

function nestedAccountElement(depth: number): HTMLElement {
  let parent: HTMLElement = document.body;
  for (let index = 0; index < depth; index += 1) {
    const child = document.createElement('div');
    parent.append(child);
    parent = child;
  }
  const leaf = document.createElement('span');
  leaf.id = 'deep-account';
  leaf.textContent = 'user@example.test';
  parent.append(leaf);
  return leaf;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('account teach picker', () => {
  afterEach(() => stopPicker());

  it('explains an unstorable account element and still accepts the next click', async () => {
    document.body.innerHTML = '<p id="shallow-account">user@example.test</p>';
    nestedAccountElement(40);
    let target: Element | null = document.querySelector('#deep-account');
    mockHitTarget(() => target);
    const sendMessage = vi.fn(async (message: { type: string }) => (
      message.type === 'SAVE_ACCOUNT_ANCHOR' ? { saved: true } : {}
    ));
    (globalThis as { chrome?: unknown }).chrome = { runtime: { sendMessage } };
    startPicker('fixture:account-deep', undefined, 'account');

    window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true, clientX: 10, clientY: 10, button: 0 }));
    await tick();
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'SAVE_ACCOUNT_ANCHOR' }));
    expect(pickerShadow()?.querySelector('[data-hint]')?.textContent).toMatch(/cannot be saved/i);

    target = document.querySelector('#shallow-account');
    window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true, clientX: 60, clientY: 60, button: 0 }));
    await tick();
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'SAVE_ACCOUNT_ANCHOR',
      providerId: 'fixture:account-deep',
    }));
  });
});
