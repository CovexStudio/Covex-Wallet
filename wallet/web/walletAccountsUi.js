// walletAccountsUi.js - account choices on request cards, and the request-safe wallet switch.
//
// Every request card offers:
//   Create a new wallet                 a fresh wallet is made on this device, then the card returns
//   Log in to another existing wallet   a saved wallet on this device, or one restored from its
//                                       recovery words or private key
//
// A connection request stays queued while the wallet changes, so the site ends up connected to
// the wallet the person picked. A signing, message or send request is bound to the wallet that
// was active when it arrived, so changing the wallet declines it and the site asks again.

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function onlyConnectPending(list) {
  return Array.isArray(list) && list.length > 0 && list.every((item) => item && item.kind === 'connect');
}

/**
 * deps: { roster, keyring, snapshotCurrentWallet, activateSetupTab, refresh, pendingList,
 *         cancelPending, showError, clearError }
 */
export function createAccountActions(deps) {
  const { roster, keyring } = deps;

  async function pendingKinds() {
    try { return deps.pendingList() || []; } catch { return []; }
  }

  /** Cancel waiting requests unless every one of them is a connection request. */
  async function settlePendingBeforeChange() {
    const list = await pendingKinds();
    if (list.length && !onlyConnectPending(list)) deps.cancelPending();
  }

  async function switchTo(id) {
    deps.clearError?.();
    try {
      await deps.snapshotCurrentWallet();
      await settlePendingBeforeChange();
      await keyring.lock();
      await roster.activate(id);
      await deps.refresh({ focusScreen: 'locked' });
    } catch (error) { deps.showError?.(error); }
  }

  async function beginAdd(tab) {
    deps.clearError?.();
    try {
      const state = await keyring.getState();
      if (state.hasVault) {
        await deps.snapshotCurrentWallet(state);
        await settlePendingBeforeChange();
        await keyring.lock();
        await roster.parkActiveForAdd();
      }
      deps.activateSetupTab(tab === 'restore' ? 'restore' : 'create');
      await deps.refresh({ focusScreen: 'fresh' });
      if (tab === 'restore') {
        requestAnimationFrame(() => {
          const field = document.querySelector('#setup-restore input, #setup-restore textarea, #setup-restore button');
          field?.focus?.({ preventScroll: true });
        });
      }
    } catch (error) { deps.showError?.(error); }
  }

  async function backToSaved() {
    deps.clearError?.();
    try {
      await roster.restoreIfEmpty();
      await deps.refresh({ focusScreen: 'locked' });
    } catch (error) { deps.showError?.(error); }
  }

  function buildChooser({ item, state }) {
    const box = el('section', 'acct-chooser');
    box.setAttribute('aria-label', 'Wallet for this request');
    const isConnect = item?.kind === 'connect';

    const head = el('div', 'acct-chooser-head');
    head.append(el('span', 'acct-chooser-label', 'Wallet for this request'));
    const current = el('span', 'acct-chooser-current', '');
    head.append(current);
    box.append(head);

    const list = el('div', 'acct-list');
    list.hidden = true;
    const note = el('p', 'acct-note');
    note.hidden = true;
    if (!isConnect) {
      note.hidden = false;
      note.textContent = 'Changing the wallet declines this request, because it was made for the wallet that is open now. The site can ask again.';
    }

    const actions = el('div', 'acct-actions');
    const create = el('button', 'acct-button', 'Create a new wallet');
    create.type = 'button';
    create.onclick = () => { void beginAdd('create'); };
    const other = el('button', 'acct-button', 'Log in to another existing wallet');
    other.type = 'button';
    other.setAttribute('aria-expanded', 'false');
    actions.append(create, other);
    box.append(actions, list, note);

    roster.list().then((rows) => {
      const active = rows.find((row) => row.active);
      current.textContent = state?.hasVault
        ? (active ? active.label : 'This wallet')
        : (rows.length ? 'No wallet open' : 'No wallet yet');
      const atCap = rows.length >= (deps.maxWallets || 8);
      if (atCap) {
        create.disabled = true;
        create.title = 'This device already holds the most wallets it can save. Remove one in Settings first.';
      }
      const others = rows.filter((row) => !row.active);
      list.textContent = '';
      if (others.length) {
        list.append(el('p', 'acct-list-head', 'Saved on this device'));
        for (const row of others) {
          const pick = el('button', 'acct-pick');
          pick.type = 'button';
          pick.dataset.initial = (String(row.label || 'W').trim().charAt(0) || 'W').toUpperCase();
          const name = el('span', 'acct-pick-name', row.label);
          const meta = el('span', 'acct-pick-meta', row.preview || 'Saved on this device');
          pick.append(name, meta);
          pick.onclick = () => { void switchTo(row.id); };
          list.append(pick);
        }
      }
      const restore = el('button', 'acct-pick acct-pick-restore');
      restore.type = 'button';
      restore.append(
        el('span', 'acct-pick-name', 'Restore with recovery words or a private key'),
        el('span', 'acct-pick-meta', 'Adds that wallet to this device'),
      );
      restore.disabled = atCap;
      restore.onclick = () => { void beginAdd('restore'); };
      list.append(restore);
      if (!state?.hasVault && rows.length) {
        const back = el('button', 'acct-pick acct-pick-back');
        back.type = 'button';
        back.append(el('span', 'acct-pick-name', 'Back to saved wallets'));
        back.onclick = () => { void backToSaved(); };
        list.append(back);
      }
      if (!others.length) {
        // Nothing saved besides the open wallet: go straight to the restore form.
        other.onclick = () => {
          if (atCap) return;
          void beginAdd('restore');
        };
      } else {
        other.onclick = () => {
          const open = list.hidden;
          list.hidden = !open;
          other.setAttribute('aria-expanded', String(open));
        };
      }
    }).catch(() => {
      current.textContent = '';
      other.onclick = () => { void beginAdd('restore'); };
    });
    return box;
  }

  return { switchTo, beginAdd, backToSaved, buildChooser, settlePendingBeforeChange };
}
