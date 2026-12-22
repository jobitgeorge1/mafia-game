/**
 * undercover-client.js — Frontend client for the Undercover / Imposter game.
 *
 * Completely isolated from client.js — own UCState object, own socket events
 * (all uc_ prefixed), own screen/panel renderers. Shares only:
 *   - The Socket.io connection object (State.socket from client.js — read-only)
 *   - Global utility functions: toast(), escHtml(), qs() — defined in client.js
 *   - The #toast-container, #connection-bar, #modal-overlay DOM elements
 *   - showScreen() — switches between all screens including UC screens
 *
 * SECRECY MODEL:
 *   - myWord is received ONLY via uc_game_started (server sends per-socket)
 *   - It is stored ONLY in UCState.myWord — never broadcast or logged
 *   - All other player data from state_snapshot never includes other players' words
 *   - The word is shown in a modal (private) then in the word pill header
 */

// ─────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────
const UCState = {
  playerId:      null,
  playerName:    null,
  roomCode:      null,
  isHost:        false,

  gameState:     null,   // latest full state snapshot
  phase:         null,
  myRole:        null,
  myRoleMeta:    null,
  myWord:        null,   // PRIVATE — only this client ever sees this value

  categories:    [],     // category list from server

  // Clue giving
  clueSubmitted: false,

  // Voting
  myVote:        null,

  // Guess (blank/undercover)
  isMyGuessTurn: false,

  // Timer
  timerInterval: null,
  phaseEndTime:  null,
  clueTimerInterval: null,

  // Pass-the-phone
  ptpPlayers:    [],   // ordered list { id, name, role, word } for reveal sequence
  ptpIndex:      0,    // current player index in the reveal sequence
  isLocalMode:   false, // true = single-device game, all players on one socket
  allPlayerIds:  [],    // all player IDs in local mode (for submitting actions)
  localPlayerId: null,  // which player's "turn" it currently is in local mode
};

const UC_SESSION_KEY = 'uc_session';
const UC_AVATARS     = ['🧑','👩','👨','🧔','👱','🧕','👲','🧓','👴','👵','🧑‍🦰','🧑‍🦱'];
const UC_CIRCUMFERENCE = 2 * Math.PI * 18;

const UC_PHASE_LABELS = {
  uc_lobby:        { label: 'Lobby',       cls: '' },
  uc_word_reveal:  { label: 'Word Reveal', cls: 'phase-uc-word' },
  uc_clue_giving:  { label: 'Clue Giving', cls: 'phase-uc-clue' },
  uc_discussion:   { label: 'Discussion',  cls: 'phase-uc-discuss' },
  uc_voting:       { label: 'Voting',      cls: 'phase-uc-vote' },
  uc_vote_result:  { label: 'Result',      cls: 'phase-uc-vote' },
  uc_blank_guess:  { label: 'Last Guess',  cls: 'phase-uc-guess' },
  uc_game_over:    { label: 'Game Over',   cls: 'phase-gameover' },
};

// ─────────────────────────────────────────────
// INIT — runs after client.js DOMContentLoaded
// ─────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  bindGamePickerEvents();
  bindUcHomeEvents();
  bindUcLocalEvents();
  bindUcLobbyEvents();
  bindUcGameEvents();
  // Socket is initialised by client.js; we attach our listeners after a tick
  setTimeout(initUcSocket, 0);
  attemptUcReconnect();
});

// ─────────────────────────────────────────────
// GAME PICKER (home screen toggle)
// ─────────────────────────────────────────────
function bindGamePickerEvents() {
  qs('#pick-mafia')?.addEventListener('click', () => switchGamePicker('mafia'));
  qs('#pick-undercover')?.addEventListener('click', () => switchGamePicker('undercover'));
}

function switchGamePicker(game) {
  document.body.classList.toggle('game-undercover', game === 'undercover');
  qs('#pick-mafia')?.classList.toggle('active', game === 'mafia');
  qs('#pick-undercover')?.classList.toggle('active', game === 'undercover');

  // CSS driven by body.game-undercover class — no inline styles needed.
  // Remove any inline display overrides so CSS rules take full control.
  document.querySelectorAll('.card.mafia-card, .card.uc-card').forEach(c => {
    c.style.display = '';
  });

  // Switch rules panel content
  qs('#rules-mafia')?.classList.toggle('hidden', game === 'undercover');
  qs('#rules-undercover')?.classList.toggle('hidden', game === 'mafia');

  // Clear errors
  qs('#home-error')?.classList.add('hidden');
  qs('#uc-home-error')?.classList.add('hidden');
}

// ─────────────────────────────────────────────
// HOME SCREEN — UC CREATE / JOIN
// ─────────────────────────────────────────────
function bindUcHomeEvents() {
  qs('#uc-btn-create')?.addEventListener('click', () => {
    const name = ucSanitizeName(qs('#uc-create-name')?.value || '');
    if (!ucValidateName(name)) return;
    clearUcHomeError();
    getSocket().emit('uc_create_room', { playerName: name });
  });

  qs('#uc-create-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') qs('#uc-btn-create')?.click();
  });

  qs('#uc-btn-join')?.addEventListener('click', () => {
    const name = ucSanitizeName(qs('#uc-join-name')?.value || '');
    const code = (qs('#uc-join-code')?.value || '').trim().toUpperCase();
    if (!ucValidateName(name)) return;
    if (!code || code.length !== 6) { showUcHomeError('Enter a 6-character room code.'); return; }
    clearUcHomeError();
    getSocket().emit('uc_join_room', { roomCode: code, playerName: name });
  });

  qs('#uc-join-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') qs('#uc-join-code')?.focus();
  });
  qs('#uc-join-code')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') qs('#uc-btn-join')?.click();
  });
  qs('#uc-join-code')?.addEventListener('input', e => {
    e.target.value = e.target.value.toUpperCase();
  });
}

// ─────────────────────────────────────────────
// PASS-THE-PHONE LOCAL SETUP (one-device mode)
// ─────────────────────────────────────────────

const MAX_LOCAL_PLAYERS = 12;
const MIN_LOCAL_PLAYERS = 3;

// Local settings state — mirrors what will be sent to server
const LocalSettings = {
  category:        'random',
  customWordA:     '',
  customWordB:     '',
  undercoverCount: 1,
  includeBlank:    false,
  clueTimeLimit:   60,
  voteTime:        45,
  maxRounds:       0,
  revealRoleOnElim: true,
};

function bindUcLocalEvents() {
  initLocalNameList();

  // Fetch category list from server as soon as socket is ready
  const fetchCategories = () => {
    const s = getSocket();
    if (!s?.connected) { setTimeout(fetchCategories, 300); return; }
    s.emit('uc_get_categories');
  };
  setTimeout(fetchCategories, 100);

  // Add player button
  qs('#uc-local-add-player')?.addEventListener('click', addLocalPlayerRow);

  // Category chips are wired by populateLocalCategorySelect (called from uc_categories event)
  // Custom word inputs
  let customDebounce;
  ['#uc-local-word-a', '#uc-local-word-b'].forEach(sel => {
    qs(sel)?.addEventListener('input', () => {
      clearTimeout(customDebounce);
      customDebounce = setTimeout(() => {
        LocalSettings.customWordA = qs('#uc-local-word-a')?.value?.trim() || '';
        LocalSettings.customWordB = qs('#uc-local-word-b')?.value?.trim() || '';
      }, 400);
    });
  });

  // Toggle groups
  [
    ['#uc-local-imp-count',   'undercoverCount', v => parseInt(v)],
    ['#uc-local-blank',       'includeBlank',    v => v === 'true'],
    ['#uc-local-clue-time',   'clueTimeLimit',   v => parseInt(v)],
    ['#uc-local-vote-time',   'voteTime',        v => parseInt(v)],
    ['#uc-local-reveal-role', 'revealRoleOnElim',v => v === 'true'],
  ].forEach(([groupSel, key, parse]) => {
    qs(groupSel)?.addEventListener('click', e => {
      const btn = e.target.closest('.stg-btn');
      if (!btn) return;
      qs(groupSel).querySelectorAll('.stg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      LocalSettings[key] = parse(btn.dataset.val);
    });
  });

  // Max rounds
  let roundsDebounce;
  qs('#uc-local-max-rounds')?.addEventListener('input', e => {
    clearTimeout(roundsDebounce);
    roundsDebounce = setTimeout(() => {
      LocalSettings.maxRounds = Math.max(0, Math.min(20, parseInt(e.target.value) || 0));
    }, 400);
  });

  // Start button
  qs('#uc-local-btn-start')?.addEventListener('click', () => {
    const names = getLocalPlayerNames();
    if (names.length < MIN_LOCAL_PLAYERS) {
      showLocalError(`Need at least ${MIN_LOCAL_PLAYERS} player names.`);
      return;
    }
    // Validate custom words if needed
    if (LocalSettings.category === 'custom') {
      if (!LocalSettings.customWordA || !LocalSettings.customWordB) {
        showLocalError('Enter both custom words, or choose a different category.');
        return;
      }
    }
    clearLocalError();
    getSocket().emit('uc_local_start', {
      playerNames: names,
      settings: { ...LocalSettings },
    });
  });
}

function initLocalNameList() {
  const list = qs('#uc-local-name-list');
  if (!list) return;
  list.innerHTML = '';
  for (let i = 0; i < 4; i++) addLocalPlayerRow();
}

function addLocalPlayerRow() {
  const list = qs('#uc-local-name-list');
  if (!list) return;
  const count = list.querySelectorAll('.local-name-row').length;
  if (count >= MAX_LOCAL_PLAYERS) return;

  const row = document.createElement('div');
  row.className = 'local-name-row';
  row.innerHTML = `
    <span class="local-name-num">${count + 1}</span>
    <input type="text" class="uc-input local-name-input"
      placeholder="Player ${count + 1}" maxlength="20" autocomplete="off" />
    <button class="btn btn-ghost btn-sm local-name-remove" title="Remove">✕</button>
  `;
  row.querySelector('.local-name-remove')?.addEventListener('click', () => {
    row.remove();
    renumberLocalRows();
  });
  row.querySelector('input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addLocalPlayerRow();
      const inputs = qs('#uc-local-name-list')?.querySelectorAll('.local-name-input');
      inputs?.[inputs.length - 1]?.focus();
    }
  });
  list.appendChild(row);

  // Hide add button once at max
  const addBtn = qs('#uc-local-add-player');
  if (addBtn) addBtn.style.display = count + 1 >= MAX_LOCAL_PLAYERS ? 'none' : '';
}

function renumberLocalRows() {
  const rows = qs('#uc-local-name-list')?.querySelectorAll('.local-name-row') || [];
  rows.forEach((row, i) => {
    const numEl = row.querySelector('.local-name-num');
    if (numEl) numEl.textContent = i + 1;
    const inp = row.querySelector('.local-name-input');
    if (inp && !inp.value) inp.placeholder = `Player ${i + 1}`;
  });
  const addBtn = qs('#uc-local-add-player');
  if (addBtn) addBtn.style.display = rows.length >= MAX_LOCAL_PLAYERS ? 'none' : '';
}

function getLocalPlayerNames() {
  const inputs = qs('#uc-local-name-list')?.querySelectorAll('.local-name-input') || [];
  const names = [];
  const seen = new Set();
  for (const inp of inputs) {
    const n = inp.value.trim().replace(/[<>]/g, '').slice(0, 20);
    if (!n) continue;
    if (seen.has(n.toLowerCase())) continue; // skip duplicates silently
    seen.add(n.toLowerCase());
    names.push(n);
  }
  return names;
}

function showLocalError(msg) {
  const el = qs('#uc-local-error');
  if (el) { el.textContent = msg; el.classList.remove('hidden'); }
}
function clearLocalError() {
  qs('#uc-local-error')?.classList.add('hidden');
}

// ─────────────────────────────────────────────
// LOBBY EVENTS
// ─────────────────────────────────────────────
function bindUcLobbyEvents() {
  qs('#uc-btn-copy-code')?.addEventListener('click', () => {
    const code = qs('#uc-lobby-room-code')?.textContent;
    navigator.clipboard?.writeText(code).then(() => toast('Room code copied!', 'success'));
  });

  qs('#uc-btn-start')?.addEventListener('click', () => {
    getSocket().emit('uc_start_game', { roomCode: UCState.roomCode });
  });

  qs('#uc-btn-leave-lobby')?.addEventListener('click', () => {
    getSocket().emit('uc_leave_room', { roomCode: UCState.roomCode });
    clearUcSession();
    showScreen('home');
  });

  qs('#uc-btn-cancel-lobby')?.addEventListener('click', () => {
    if (!confirm('Cancel this room? All players will be sent back to home.')) return;
    getSocket().emit('uc_cancel_game', { roomCode: UCState.roomCode });
  });

  // Settings controls (host only — changes sent on each interaction)
  bindSettingsControls();
}

function bindSettingsControls() {
  // Category chips are wired by populateCategorySelect (called from uc_categories / uc_room_created / uc_room_joined)

  // Custom words — debounced
  let customDebounce;
  ['#uc-custom-word-a', '#uc-custom-word-b'].forEach(sel => {
    qs(sel)?.addEventListener('input', () => {
      clearTimeout(customDebounce);
      customDebounce = setTimeout(() => {
        emitSettingsChange({
          customWordA: qs('#uc-custom-word-a')?.value || '',
          customWordB: qs('#uc-custom-word-b')?.value || '',
        });
      }, 600);
    });
  });

  // Toggle groups
  [
    ['#uc-undercover-count-group', 'undercoverCount', v => parseInt(v)],
    ['#uc-include-blank-group',    'includeBlank',    v => v === 'true'],
    ['#uc-clue-time-group',        'clueTimeLimit',   v => parseInt(v)],
    ['#uc-vote-time-group',        'voteTime',        v => parseInt(v)],
    ['#uc-pass-phone-group',       'passThePhone',    v => v === 'true'],
  ].forEach(([groupSel, key, parse]) => {
    qs(groupSel)?.addEventListener('click', e => {
      const btn = e.target.closest('.stg-btn');
      if (!btn) return;
      qs(groupSel).querySelectorAll('.stg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      emitSettingsChange({ [key]: parse(btn.dataset.val) });
    });
  });

  // Checkboxes
  [
    ['#uc-show-category', 'showCategoryToAll'],
    ['#uc-allow-skip',    'allowSkipClue'],
    ['#uc-reveal-role',   'revealRoleOnElim'],
  ].forEach(([sel, key]) => {
    qs(sel)?.addEventListener('change', e => {
      emitSettingsChange({ [key]: e.target.checked });
    });
  });

  // Max rounds
  let roundsDebounce;
  qs('#uc-max-rounds')?.addEventListener('input', e => {
    clearTimeout(roundsDebounce);
    roundsDebounce = setTimeout(() => {
      emitSettingsChange({ maxRounds: Math.max(0, Math.min(20, parseInt(e.target.value) || 0)) });
    }, 500);
  });
}

function emitSettingsChange(partial) {
  if (!UCState.isHost) return;
  getSocket().emit('uc_update_settings', { roomCode: UCState.roomCode, settings: partial });
}

// ─────────────────────────────────────────────
// GAME EVENTS (chat, vote, clue, guess)
// ─────────────────────────────────────────────
function bindUcGameEvents() {
  qs('#uc-btn-chat-send')?.addEventListener('click', sendUcChat);
  qs('#uc-chat-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') sendUcChat();
  });

  qs('#uc-btn-vote-skip')?.addEventListener('click', () => submitUcVote('skip'));

  qs('#uc-btn-host-end-clues')?.addEventListener('click', () => {
    getSocket().emit('uc_host_end_clues', { roomCode: UCState.roomCode });
  });

  qs('#uc-btn-host-end-vote')?.addEventListener('click', () => {
    getSocket().emit('uc_host_end_vote', { roomCode: UCState.roomCode });
  });

  qs('#uc-btn-submit-guess')?.addEventListener('click', submitUcGuess);
  qs('#uc-guess-field')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') submitUcGuess();
  });

  qs('#uc-btn-toggle-log')?.addEventListener('click', () => {
    qs('#uc-event-log-panel')?.classList.toggle('hidden');
  });

  // ── Leave / Cancel game ───────────────────
  qs('#uc-btn-leave-game')?.addEventListener('click', () => {
    if (!confirm('Leave the game? You won\'t be able to rejoin.')) return;
    getSocket().emit('uc_leave_room', { roomCode: UCState.roomCode });
    clearUcSession();
    showScreen('home');
  });

  qs('#uc-btn-cancel-game')?.addEventListener('click', () => {
    if (!confirm('Cancel the game for everyone? This will end the game immediately.')) return;
    getSocket().emit('uc_cancel_game', { roomCode: UCState.roomCode });
  });
}

function sendUcChat() {
  const input = qs('#uc-chat-input');
  const msg = (input?.value || '').trim();
  if (!msg) return;
  getSocket().emit('uc_send_chat', { roomCode: UCState.roomCode, message: msg });
  input.value = '';
}

function submitUcVote(targetId) {
  getSocket().emit('uc_submit_vote', { roomCode: UCState.roomCode, targetId });
  UCState.myVote = targetId;
  // Visual feedback
  qs('#uc-vote-action-area')?.querySelectorAll('.vote-btn').forEach(btn => {
    btn.classList.toggle('voted', btn.dataset.targetId === targetId);
  });
  qs('#uc-btn-vote-skip')?.classList.toggle('btn-primary', targetId === 'skip');
  qs('#uc-btn-vote-skip')?.classList.toggle('btn-ghost', targetId !== 'skip');
}

function submitUcGuess() {
  const field = qs('#uc-guess-field');
  const guess = (field?.value || '').trim();
  if (!guess) { toast('Please enter a guess.', 'error'); return; }
  getSocket().emit('uc_submit_guess', { roomCode: UCState.roomCode, guess });
  if (field) field.disabled = true;
  qs('#uc-btn-submit-guess')?.setAttribute('disabled', true);
}

// ─────────────────────────────────────────────
// SOCKET — attach listeners to existing socket
// ─────────────────────────────────────────────
function initUcSocket() {
  const s = getSocket();
  // client.js creates the socket in its own DOMContentLoaded.
  // If it isn't ready yet, retry until it is.
  if (!s) {
    setTimeout(initUcSocket, 50);
    return;
  }

  // ── Categories (for local setup screen) ──
  s.on('uc_categories', ({ categories }) => {
    UCState.categories = categories || [];
    populateLocalCategorySelect(categories);
    // Also populate the lobby category select if it's open
    populateCategorySelect(categories);
  });

  // ── Room created ──────────────────────────
  s.on('uc_room_created', ({ roomCode, playerId, playerName, categories }) => {
    UCState.playerId    = playerId;
    UCState.playerName  = playerName;
    UCState.roomCode    = roomCode;
    UCState.isHost      = true;
    UCState.categories  = categories || [];
    saveUcSession();
    showScreen('uc-lobby');
    qs('#uc-lobby-room-code').textContent = roomCode;
    populateCategorySelect(categories);
    showHostSettings(true);
    toast(`Room ${roomCode} created!`, 'success');
  });

  // ── Room joined ───────────────────────────
  s.on('uc_room_joined', ({ roomCode, playerId, playerName, isHost, state, categories }) => {
    UCState.playerId   = playerId;
    UCState.playerName = playerName;
    UCState.roomCode   = roomCode;
    UCState.isHost     = isHost;
    UCState.categories = categories || [];
    saveUcSession();
    showScreen('uc-lobby');
    qs('#uc-lobby-room-code').textContent = roomCode;
    populateCategorySelect(categories);
    showHostSettings(isHost);
    renderUcLobby(state);
    toast(`Joined room ${roomCode}`, 'success');
  });

  // ── Lobby update ──────────────────────────
  s.on('uc_lobby_update', state => {
    const me = (state.players || []).find(p => p.id === UCState.playerId);
    if (me) UCState.isHost = state.hostId === UCState.playerId;
    if (state.roomCode) qs('#uc-lobby-room-code').textContent = state.roomCode;
    renderUcLobby(state);
    showHostSettings(UCState.isHost);
  });

  // ── Settings updated ──────────────────────
  s.on('uc_settings_updated', ({ settings }) => {
    if (!UCState.isHost) renderSettingsView(settings);
    syncSettingsUI(settings);
  });

  // ── Game started ──────────────────────────
  s.on('uc_game_started', ({ state }) => {
    UCState.gameState      = state;
    UCState.phase          = state.phase;
    UCState.myRole         = state.myRole;
    UCState.myRoleMeta     = state.myRoleMeta;
    UCState.myWord         = state.myWord;   // PRIVATE — only stored here
    UCState.clueSubmitted  = false;
    UCState.myVote         = null;
    UCState.isMyGuessTurn  = false;

    // Show cancel button for host, leave for all
    qs('#uc-btn-cancel-game')?.classList.toggle('hidden', !UCState.isHost);

    // Pass-the-phone mode: intercept here and run the sequential reveal overlay
    if (state.passThePhone && state.ptpPlayers) {
      UCState.ptpPlayers   = state.ptpPlayers;
      UCState.ptpIndex     = 0;
      UCState.isLocalMode  = !!state.isLocalMode;
      UCState.allPlayerIds = state.allPlayerIds || [];
      if (state.roomCode) UCState.roomCode = state.roomCode;

      // Persist the full ptp state so refresh can restore it
      saveUcSession();

      // On reconnect to a ptp game, skip the reveal and go straight to game board
      if (state.isReconnect) {
        hideConnectionBar();
        toast('✅ Back in the game!', 'success', 3000);
        showScreen('uc-game');
        renderUcPhaseHeader(state.phase, state.round);
        renderUcPlayerList(state.players);
        renderUcWordPill(null, null);
        renderUcPhasePanel(state.phase, state);
        if (state.phaseEndTime) startUcTimer(state.phaseEndTime);
        return;
      }

      showScreen('uc-game');
      renderUcPhaseHeader(state.phase, state.round);
      renderUcPlayerList(state.players);
      renderUcWordPill(null, null); // hide word pill during PTP
      startPtpReveal();
      return;
    }

    // Persist so the word survives a refresh
    saveUcSession();

    showScreen('uc-game');
    renderUcPhaseHeader(state.phase, state.round);
    renderUcPlayerList(state.players);
    renderUcWordPill(state.myRole, state.myWord);
    showWordRevealModal(state);
    renderUcPhasePanel(state.phase, state);
    if (state.phaseEndTime) startUcTimer(state.phaseEndTime);
  });

  // ── Phase change ──────────────────────────
  s.on('uc_phase_change', data => {
    UCState.phase        = data.phase;
    UCState.phaseEndTime = data.phaseEndTime || null;
    UCState.clueSubmitted = false;
    UCState.myVote       = null;
    UCState.isMyGuessTurn = false;

    renderUcPhaseHeader(data.phase, data.round);
    startUcTimer(data.phaseEndTime);

    // Handle blank guess phase announcement
    if (data.phase === 'uc_blank_guess') {
      renderUcBlankGuessPanel(data.guesserName, data.isUndercover, false);
      showUcPanel('uc-panel-blank-guess');
    }

    // Keep session current so refresh mid-game lands on the right phase
    saveUcSession();

    // Request fresh state to get updated player list & clues
    getSocket().emit('uc_request_state', { roomCode: UCState.roomCode });
  });

  // ── State snapshot ────────────────────────
  s.on('uc_state_snapshot', ({ state, isReconnect }) => {
    // myWord secrecy:
    //   - During normal play: keep what's already in memory (set by uc_game_started).
    //   - After a page refresh: memory is null but localStorage restored it via
    //     attemptUcReconnect, OR the server just included it in state.myWord.
    //     Accept whichever is available.
    UCState.myWord = UCState.myWord || state.myWord || null;

    UCState.gameState  = state;
    UCState.phase      = state.phase;
    UCState.myRole     = state.myRole   || UCState.myRole;
    UCState.myRoleMeta = state.myRoleMeta || UCState.myRoleMeta;
    UCState.isHost     = state.isHostPlayer || UCState.isHost;

    if (isReconnect) {
      hideConnectionBar();
      toast('✅ Back in the game!', 'success', 3000);
      // Re-save session with any server-updated fields
      saveUcSession();
    }

    if (state.phase === 'uc_lobby') {
      showScreen('uc-lobby');
      qs('#uc-lobby-room-code').textContent = state.roomCode || UCState.roomCode || '';
      renderUcLobby(state);
      showHostSettings(UCState.isHost);
      return;
    }

    // Show cancel button for host in-game
    qs('#uc-btn-cancel-game')?.classList.toggle('hidden', !UCState.isHost);

    showScreen('uc-game');
    renderUcPhaseHeader(state.phase, state.round);
    renderUcPlayerList(state.players);
    renderUcWordPill(state.myRole, UCState.myWord);

    // On reconnect, always re-render the active phase panel
    // (even result phases — player needs to see current state)
    renderUcPhasePanel(state.phase, state);

    if (state.phaseEndTime) startUcTimer(state.phaseEndTime);
    if (state.voteTally && state.phase === 'uc_voting') {
      renderUcVoteTally(state.voteTally);
      updateUcVoteButtons(state.voteTally);
    }
  });

  // ── Clue update (any player submitted/updated — simultaneous) ──
  s.on('uc_clue_update', data => {
    if (UCState.gameState) {
      UCState.gameState.clues          = data.clues || [];
      UCState.gameState.submittedCount = data.submittedCount;
      UCState.gameState.totalAlive     = data.totalAlive;
    }
    // Mark myself as having clued if my entry appears
    if (data.clues?.some(c => c.playerId === UCState.playerId)) {
      UCState.clueSubmitted = true;
    }
    renderClueBoardLive(data.clues || [], data.submittedCount, data.totalAlive);
    // Refresh my input area (may change from "submit" to "update")
    if (UCState.gameState) renderMyClueInput(UCState.gameState);
  });

  // ── Vote update ───────────────────────────
  s.on('uc_vote_update', tally => {
    renderUcVoteTally(tally);
    updateUcVoteButtons(tally);
  });

  // ── Vote result ───────────────────────────
  s.on('uc_vote_result', result => {
    renderUcVoteResult(result);
    showUcPanel('uc-panel-vote-result');
    getSocket().emit('uc_request_state', { roomCode: UCState.roomCode });
  });

  // ── Blank guess prompt (private) ──────────
  s.on('uc_blank_guess_prompt', data => {
    UCState.isMyGuessTurn = true;
    renderUcBlankGuessPanel(data.playerName, false, true, data.deadline);
    showUcPanel('uc-panel-blank-guess');
    startUcGuessCountdown(data.deadline);
  });

  // ── Undercover guess prompt (private) ─────
  s.on('uc_undercover_guess_prompt', data => {
    UCState.isMyGuessTurn = true;
    renderUcBlankGuessPanel(data.playerName, true, true, data.deadline);
    showUcPanel('uc-panel-blank-guess');
    startUcGuessCountdown(data.deadline);
  });

  // ── Guess result ──────────────────────────
  s.on('uc_guess_result', result => {
    stopUcClueTimer();
    addUcSystemChat(
      result.correct
        ? `🎯 ${escHtml(result.playerName)} guessed "${escHtml(result.guess)}" — CORRECT! ${result.isUndercover ? 'Impersonator' : 'Blank'} wins!`
        : `❌ ${escHtml(result.playerName)} guessed "${escHtml(result.guess || '?')}" — Wrong!`
    );
    toast(result.correct ? '🎯 Correct guess!' : '❌ Wrong guess!', result.correct ? 'success' : 'error', 4000);
  });

  // ── Game over ─────────────────────────────
  s.on('uc_game_over', data => {
    UCState.phase = 'uc_game_over';
    stopUcTimer();
    stopUcClueTimer();
    renderUcPhaseHeader('uc_game_over', UCState.gameState?.round || 0);
    renderUcGameOver(data);
    showUcPanel('uc-panel-game-over');
  });

  // ── Chat ──────────────────────────────────
  s.on('uc_chat_message', ({ senderName, message, timestamp, isDeadChat }) => {
    addUcChatMessage(senderName, message, timestamp, isDeadChat);
  });

  // ── Player left ───────────────────────────
  s.on('uc_player_left', ({ playerName, isDisconnect }) => {
    const reason = isDisconnect ? 'disconnected' : 'left';
    toast(`${playerName} ${reason}.`, 'warning');
    addUcSystemChat(`${playerName} ${reason}.`);
  });

  // ── Action confirmed ──────────────────────
  s.on('uc_action_confirmed', ({ message }) => {
    toast(message, 'success');
  });

  // ── Error ─────────────────────────────────
  s.on('uc_error', ({ message }) => {
    toast(message, 'error');
    showUcHomeError(message);
  });

  // ── Room closed ───────────────────────────
  s.on('uc_room_closed', ({ reason }) => {
    clearUcSession();
    toast(reason || 'Room was closed.', 'warning', 5000);
    setTimeout(() => showScreen('home'), 3000);
  });
}

// ─────────────────────────────────────────────
// LOBBY RENDERING
// ─────────────────────────────────────────────
function renderUcLobby(state) {
  if (!state) return;
  const { players = [], hostId, minPlayers = 3, maxPlayers = 12 } = state;
  const count = players.length;

  qs('#uc-lobby-player-count').textContent = `${count} / ${maxPlayers} players`;

  const list = qs('#uc-lobby-player-list');
  list.innerHTML = '';
  players.forEach((p, i) => {
    const isYou  = p.id === UCState.playerId;
    const isHost = p.id === hostId;
    const li = document.createElement('li');
    li.className = `player-list-item${isYou ? ' is-you' : ''}`;
    li.innerHTML = `
      <div class="player-avatar">${UC_AVATARS[i % UC_AVATARS.length]}</div>
      <span class="player-name">${escHtml(p.name)}</span>
      ${isHost ? '<span class="player-host-badge">Host</span>' : ''}
      ${isYou  ? '<span class="player-you-badge">You</span>' : ''}
      ${!p.connected ? '<span class="player-tag">(offline)</span>' : ''}
    `;
    list.appendChild(li);
  });

  const isHost = hostId === UCState.playerId;
  const canStart = isHost && count >= minPlayers;
  const startBtn = qs('#uc-btn-start');
  startBtn.disabled = !canStart;
  startBtn.style.display = isHost ? '' : 'none';

  // Cancel lobby button — host only
  const cancelBtn = qs('#uc-btn-cancel-lobby');
  if (cancelBtn) cancelBtn.classList.toggle('hidden', !isHost);

  qs('#uc-host-note').textContent = isHost
    ? (count < minPlayers
        ? `Need ${minPlayers - count} more player${minPlayers - count !== 1 ? 's' : ''} to start.`
        : 'Ready to start!')
    : `Waiting for host to start…`;

  qs('#uc-lobby-hint').textContent = count < minPlayers
    ? `Waiting for players… (need at least ${minPlayers})`
    : `${count} players ready!`;

  if (state.settings) {
    if (!isHost) renderSettingsView(state.settings);
    syncSettingsUI(state.settings);
  }
}

function showHostSettings(isHost) {
  qs('#uc-settings-panel')?.classList.toggle('hidden', !isHost);
  qs('#uc-settings-view')?.classList.toggle('hidden', isHost);
}

// ─────────────────────────────────────────────
// CATEGORY CHIP GRIDS (multi-select)
// ─────────────────────────────────────────────

/**
 * Build a chip grid inside `container`.
 * Each chip = one category. Clicking toggles it.
 * A "✏️ Custom" chip at the end opens the custom-words row.
 * `onChangeCallback(selectedKeys)` is called whenever selection changes.
 */
function buildCategoryChipGrid(container, hintEl, categories, onChangeCallback) {
  if (!container || !categories?.length) return;
  container.innerHTML = '';

  const selected = new Set();

  const updateHint = () => {
    if (!hintEl) return;
    const hasCustom = selected.has('custom');
    if (selected.size === 0) {
      hintEl.textContent = 'None selected — picks from all categories';
    } else if (hasCustom && selected.size === 1) {
      hintEl.textContent = 'Using your custom words';
    } else {
      const names = [...selected]
        .filter(k => k !== 'custom')
        .map(k => categories.find(c => c.key === k)?.label || k);
      hintEl.textContent = `${names.length} categor${names.length === 1 ? 'y' : 'ies'} selected`;
    }
  };

  const fireChange = () => {
    updateHint();
    const isCustomOnly = selected.has('custom') && selected.size === 1;
    const isCustomMixed = selected.has('custom') && selected.size > 1;
    // If custom is selected, pass 'custom'; otherwise pass array of keys (empty = random all)
    if (isCustomOnly || isCustomMixed) {
      onChangeCallback('custom', [...selected].filter(k => k !== 'custom'));
    } else {
      onChangeCallback([...selected]);
    }
  };

  // Category chips
  categories.forEach(cat => {
    const chip = document.createElement('button');
    chip.type      = 'button';
    chip.className = 'cat-chip';
    chip.dataset.key = cat.key;
    chip.innerHTML = `${cat.emoji ? escHtml(cat.emoji) + ' ' : ''}<span>${escHtml(cat.label)}</span>`;
    chip.title     = `${cat.pairCount} word pairs`;
    chip.addEventListener('click', () => {
      if (selected.has(cat.key)) {
        selected.delete(cat.key);
        chip.classList.remove('active');
      } else {
        selected.add(cat.key);
        chip.classList.add('active');
      }
      fireChange();
    });
    container.appendChild(chip);
  });

  // Custom chip
  const customChip = document.createElement('button');
  customChip.type      = 'button';
  customChip.className = 'cat-chip cat-chip-custom';
  customChip.dataset.key = 'custom';
  customChip.innerHTML = '✏️ <span>Custom</span>';
  customChip.title     = 'Enter your own word pair';
  customChip.addEventListener('click', () => {
    if (selected.has('custom')) {
      selected.delete('custom');
      customChip.classList.remove('active');
    } else {
      selected.add('custom');
      customChip.classList.add('active');
    }
    fireChange();
  });
  container.appendChild(customChip);

  updateHint();
}

/** Populate the lobby chip grid */
function populateCategorySelect(categories) {
  const container = qs('#uc-setting-category-chips');
  const hintEl    = qs('#uc-setting-category-hint');
  buildCategoryChipGrid(container, hintEl, categories, (val, _extra) => {
    const isCustom = val === 'custom';
    qs('#uc-custom-words-row')?.classList.toggle('hidden', !isCustom);
    emitSettingsChange({ category: isCustom ? 'custom' : val });
  });
}

/** Populate the local card chip grid */
function populateLocalCategorySelect(categories) {
  const container = qs('#uc-local-category-chips');
  const hintEl    = qs('#uc-local-category-hint');
  buildCategoryChipGrid(container, hintEl, categories, (val, _extra) => {
    const isCustom = val === 'custom';
    LocalSettings.category = val; // array or 'custom'
    qs('#uc-local-custom-row')?.classList.toggle('hidden', !isCustom);
  });
}

function renderSettingsView(settings) {
  const container = qs('#uc-settings-view-content');
  if (!container) return;

  // Readable category label
  const cat = settings.category;
  let catLabel;
  if (!cat || cat === 'random' || (Array.isArray(cat) && cat.length === 0)) {
    catLabel = 'Random (all)';
  } else if (cat === 'custom') {
    catLabel = 'Custom words';
  } else if (Array.isArray(cat)) {
    // Look up labels from cached category list
    const catList = UCState.categories || [];
    const names = cat.map(k => catList.find(c => c.key === k)?.label || k);
    catLabel = names.join(', ');
  } else {
    const catList = UCState.categories || [];
    catLabel = catList.find(c => c.key === cat)?.label || cat;
  }

  const rows = [
    ['Category',          catLabel],
    ['Impersonators',     settings.undercoverCount],
    ['Blank',             settings.includeBlank ? 'On' : 'Off'],
    ['Clue Timer',        settings.clueTimeLimit === 0 ? '∞ Unlimited' : `${settings.clueTimeLimit}s`],
    ['Vote Timer',        settings.voteTime === 0 ? '∞ Unlimited' : `${settings.voteTime}s`],
    ['Show Category',     settings.showCategoryToAll ? 'Yes' : 'No'],
    ['Reveal on Elim',    settings.revealRoleOnElim ? 'Yes' : 'No'],
    ['Max Rounds',        settings.maxRounds === 0 ? 'Unlimited' : settings.maxRounds],
    ['📱 Pass-the-Phone', settings.passThePhone ? 'On' : 'Off'],
  ];
  container.innerHTML = rows.map(([k, v]) =>
    `<div class="uc-settings-view-row"><span>${k}</span><span>${escHtml(String(v))}</span></div>`
  ).join('');
}

/** Sync the settings panel UI to match server state (so late-joiners see correct state) */
function syncSettingsUI(settings) {
  if (!UCState.isHost) return;

  // Category chips — mark the right ones active
  const cat = settings.category;
  const selectedKeys = new Set(
    Array.isArray(cat) ? cat : (cat && cat !== 'random' ? [cat] : [])
  );
  qs('#uc-setting-category-chips')?.querySelectorAll('.cat-chip').forEach(chip => {
    chip.classList.toggle('active', selectedKeys.has(chip.dataset.key));
  });
  const isCustom = cat === 'custom' || (Array.isArray(cat) && cat.includes('custom'));
  qs('#uc-custom-words-row')?.classList.toggle('hidden', !isCustom);

  // Update hint text
  const hintEl = qs('#uc-setting-category-hint');
  if (hintEl) {
    if (!cat || cat === 'random' || (Array.isArray(cat) && cat.length === 0)) {
      hintEl.textContent = 'None selected — picks from all categories';
    } else if (isCustom && selectedKeys.size <= 1) {
      hintEl.textContent = 'Using your custom words';
    } else {
      const n = [...selectedKeys].filter(k => k !== 'custom').length;
      hintEl.textContent = `${n} categor${n === 1 ? 'y' : 'ies'} selected`;
    }
  }

  // Toggle groups
  const groups = {
    '#uc-undercover-count-group': String(settings.undercoverCount),
    '#uc-include-blank-group':    String(settings.includeBlank),
    '#uc-clue-time-group':        String(settings.clueTimeLimit),
    '#uc-discuss-time-group':     String(settings.discussTime),
    '#uc-vote-time-group':        String(settings.voteTime),
    '#uc-pass-phone-group':       String(settings.passThePhone),
  };
  for (const [sel, val] of Object.entries(groups)) {
    qs(sel)?.querySelectorAll('.stg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.val === val);
    });
  }

  // Checkboxes
  if (qs('#uc-show-category')) qs('#uc-show-category').checked = !!settings.showCategoryToAll;
  if (qs('#uc-allow-skip'))    qs('#uc-allow-skip').checked    = !!settings.allowSkipClue;
  if (qs('#uc-reveal-role'))   qs('#uc-reveal-role').checked   = !!settings.revealRoleOnElim;

  // Max rounds
  if (qs('#uc-max-rounds')) qs('#uc-max-rounds').value = settings.maxRounds ?? 0;
}

// ─────────────────────────────────────────────
// PHASE HEADER & TIMER
// ─────────────────────────────────────────────
function renderUcPhaseHeader(phase, round) {
  const info = UC_PHASE_LABELS[phase] || { label: phase, cls: '' };
  const badge = qs('#uc-phase-badge');
  if (badge) {
    badge.textContent = info.label;
    badge.className   = `game-phase-badge ${info.cls}`;
  }
  const roundEl = qs('#uc-round-label');
  if (roundEl) roundEl.textContent = `Round ${round || 1}`;
}

function startUcTimer(endTime) {
  stopUcTimer();
  const fill  = qs('#uc-timer-ring-fill');
  const label = qs('#uc-timer-value');
  if (!endTime) {
    if (label) label.textContent = '--';
    if (fill)  fill.style.strokeDashoffset = 0;
    return;
  }
  const totalMs = endTime - Date.now();
  UCState.timerInterval = setInterval(() => {
    const remaining = Math.max(0, endTime - Date.now());
    const sec = Math.ceil(remaining / 1000);
    if (label) label.textContent = sec;
    const ratio = totalMs > 0 ? remaining / totalMs : 0;
    if (fill) {
      fill.style.strokeDashoffset = UC_CIRCUMFERENCE * (1 - ratio);
      fill.classList.toggle('urgent', sec <= 10);
    }
    if (remaining <= 0) stopUcTimer();
  }, 250);
}

function stopUcTimer() {
  if (UCState.timerInterval) { clearInterval(UCState.timerInterval); UCState.timerInterval = null; }
}

function startUcClueTimer(endTime) {
  stopUcClueTimer();
  // Reuse the same SVG timer
  startUcTimer(endTime);
}

function stopUcClueTimer() {
  // Same as stopUcTimer for now — they share the visual
}

function startUcGuessCountdown(deadline) {
  const timerEl = qs('#uc-timer-guess') || (() => {
    const el = document.createElement('p');
    el.id = 'uc-timer-guess';
    el.className = 'uc-timer-guess';
    qs('#uc-guess-area')?.appendChild(el);
    return el;
  })();
  const tick = () => {
    const remaining = Math.max(0, deadline - Date.now());
    timerEl.textContent = `${Math.ceil(remaining / 1000)}s remaining`;
    if (remaining > 0) setTimeout(tick, 500);
  };
  tick();
}

// ─────────────────────────────────────────────
// WORD PILL
// ─────────────────────────────────────────────
function renderUcWordPill(role, word) {
  const pill  = qs('#uc-word-pill');
  const value = qs('#uc-word-value');
  if (!pill || !value) return;

  if (!role) { pill.style.display = 'none'; return; }
  pill.style.display = '';

  if (role === 'blank') {
    value.textContent = '???';
    value.className   = 'uc-word-pill-value blank-word';
  } else if (role === 'undercover') {
    value.textContent = word || '???';
    value.className   = 'uc-word-pill-value undercover-word';
  } else {
    value.textContent = word || '???';
    value.className   = 'uc-word-pill-value';
  }
}

// ─────────────────────────────────────────────
// WORD REVEAL MODAL (private)
// ─────────────────────────────────────────────
function showWordRevealModal(state) {
  const { myRole, myRoleMeta, categoryLabel } = state;
  const word    = UCState.myWord;
  const isBlank = myRole === 'blank';
  const isUC    = myRole === 'undercover';

  const content = qs('#modal-content');
  if (!content) return;

  if (isUC) {
    // Impersonator — unmistakably different layout
    content.innerHTML = `
      <div class="reveal-impersonator-banner">
        <span class="reveal-imp-emoji">🕵️</span>
        <h2 class="reveal-imp-title">YOU ARE THE<br>IMPERSONATOR</h2>
      </div>
      <div class="reveal-imp-word-block">
        <p class="reveal-imp-word-label">Your CLUE word — NOT the real word</p>
        <p class="reveal-imp-word">${escHtml(word || '???')}</p>
        ${categoryLabel ? `<p class="reveal-imp-category">Category: ${escHtml(categoryLabel)}</p>` : ''}
      </div>
      <div class="reveal-imp-rules">
        <p class="reveal-imp-rule">⚠️ Civilians have a <strong>different word</strong> — yours is a close but wrong match.</p>
        <p class="reveal-imp-rule">🎭 Blend in. Give vague clues. Don't get caught.</p>
        <p class="reveal-imp-rule">🏆 Win by surviving until you outnumber civilians, or guess their word when eliminated.</p>
      </div>
    `;
  } else if (isBlank) {
    content.innerHTML = `
      <span class="modal-role-emoji">❓</span>
      <span class="modal-role-name" style="color:var(--uc-blank-color)">Blank</span>
      <p class="modal-role-desc">You have <strong>no word at all</strong>. Listen to everyone's clues, figure out what they're describing, and bluff your way through.</p>
    `;
  } else {
    // Civilian — clear and calm
    content.innerHTML = `
      <div class="reveal-civilian-banner">
        <span class="reveal-civ-emoji">👤</span>
        <h2 class="reveal-civ-title">You are a Civilian</h2>
      </div>
      <div class="reveal-civ-word-block">
        <p class="reveal-civ-word-label">Your secret word</p>
        <p class="reveal-civ-word">${escHtml(word || '???')}</p>
        ${categoryLabel ? `<p style="font-size:0.78rem;color:var(--text-muted);margin-top:4px">Category: ${escHtml(categoryLabel)}</p>` : ''}
      </div>
      <p class="modal-role-desc">${escHtml(myRoleMeta?.description || '')}</p>
    `;
  }

  const overlay = qs('#modal-overlay');
  if (overlay) overlay.classList.remove('hidden');
}

// ─────────────────────────────────────────────
// PHASE PANELS
// ─────────────────────────────────────────────
function renderUcPhasePanel(phase, state) {
  renderUcPlayerList(state?.players || []);

  switch (phase) {
    case 'uc_word_reveal':
      renderWordRevealPanel(state);
      showUcPanel('uc-panel-word-reveal');
      break;
    case 'uc_clue_giving':
      renderCluePanelSimultaneous(state);
      showUcPanel('uc-panel-clue-giving');
      break;
    case 'uc_voting':
      renderUcVotePanel(state);
      showUcPanel('uc-panel-voting');
      break;
    case 'uc_vote_result':
      showUcPanel('uc-panel-vote-result');
      break;
    case 'uc_blank_guess':
      showUcPanel('uc-panel-blank-guess');
      break;
    case 'uc_game_over':
      showUcPanel('uc-panel-game-over');
      break;
    default:
      break;
  }
  setUcChatMode(phase, state);
}

function showUcPanel(id) {
  document.querySelectorAll('#screen-uc-game .phase-panel').forEach(p => p.classList.remove('active'));
  qs(`#${id}`)?.classList.add('active');
}

// ── Word Reveal ──
function renderWordRevealPanel(state) {
  const area = qs('#uc-word-reveal-area');
  if (!area) return;
  const role = state?.myRole || UCState.myRole;
  const word = UCState.myWord;
  const isBlank = role === 'blank';
  const isUC    = role === 'undercover';

  const cardCls  = isBlank ? 'blank-card' : isUC ? 'undercover-card' : 'civilian-card';
  const roleMeta = state?.myRoleMeta || UCState.myRoleMeta || {};

  if (isUC) {
    area.innerHTML = `
      <div class="uc-word-card ${cardCls}">
        <div class="wc-imp-header">
          <span class="wc-role-emoji">🕵️</span>
          <span class="wc-imp-role-label">IMPERSONATOR</span>
        </div>
        <div class="wc-imp-word-section">
          <p class="wc-imp-word-tag">Your CLUE word — NOT the real word</p>
          <div class="wc-word wc-imp-word">${escHtml(word || '???')}</div>
        </div>
        <div class="wc-imp-warnings">
          <p class="wc-imp-warn">⚠️ Civilians have a <strong>different word.</strong></p>
          <p class="wc-imp-warn">🎭 Blend in — give vague clues and don't get caught.</p>
        </div>
      </div>
      ${state?.categoryLabel ? `<span class="uc-category-badge">📂 ${escHtml(state.categoryLabel)}</span>` : ''}
    `;
  } else {
    area.innerHTML = `
      <div class="uc-word-card ${cardCls}">
        <span class="wc-role-emoji">${roleMeta.emoji || '❓'}</span>
        <span class="wc-role-name">${escHtml(roleMeta.label || role)}</span>
        <div class="wc-word">${isBlank ? '???' : escHtml(word || '???')}</div>
        <p class="wc-hint">${isBlank
          ? 'You have no word. Listen to everyone\'s clues and figure out the theme.'
          : 'Give a clue that hints at your word without saying it directly.'
        }</p>
      </div>
      ${state?.categoryLabel ? `<span class="uc-category-badge">📂 ${escHtml(state.categoryLabel)}</span>` : ''}
    `;
  }
}

// ── Clue Panel (Simultaneous) ──
function renderCluePanelSimultaneous(state) {
  if (!state) return;
  renderClueBoardLive(state.clues || [], state.submittedCount || 0, state.totalAlive || 0);
  renderMyClueInput(state);
  const hostCtrl = qs('#uc-host-controls');
  if (hostCtrl) hostCtrl.classList.toggle('hidden', !UCState.isHost);
}

/** Render the live clue board showing who has submitted and what they said. */
function renderClueBoardLive(clues, submittedCount, totalAlive) {
  const board = qs('#uc-clue-board');
  if (!board) return;

  // Progress bar
  const progress = qs('#uc-clue-progress');
  if (progress) {
    const pct = totalAlive > 0 ? Math.round(submittedCount / totalAlive * 100) : 0;
    progress.innerHTML = `
      <div class="uc-progress-row">
        <span>${submittedCount} of ${totalAlive} players have given clues</span>
        <div class="uc-progress-bar"><div class="uc-progress-fill" style="width:${pct}%"></div></div>
      </div>
    `;
  }

  board.innerHTML = `<h4>💬 Clues — click to see all</h4>`;

  if (clues.length === 0) {
    board.insertAdjacentHTML('beforeend', `<p class="uc-board-empty">No clues yet — be the first!</p>`);
    return;
  }

  clues.forEach((c, i) => {
    const isMe = c.playerId === UCState.playerId;
    const row  = document.createElement('div');
    row.className = `clue-entry${isMe ? ' is-mine' : ''}`;
    row.innerHTML = `
      <span class="ce-order">${i + 1}.</span>
      <span class="ce-name">${escHtml(c.playerName)}${isMe ? ' <em>(you)</em>' : ''}</span>
      ${c.skipped
        ? `<span class="ce-skip">— passed —</span>`
        : `<span class="ce-clue">"${escHtml(c.clue)}"</span>`
      }
    `;
    board.appendChild(row);
  });
}

/** Render MY clue input (submit first time, or update existing). */
function renderMyClueInput(state) {
  const container = qs('#uc-clue-my-input');
  if (!container) return;

  // Local mode: show input for each alive player who hasn't clued yet
  if (UCState.isLocalMode) {
    renderLocalClueInputs(state, container);
    return;
  }

  const players    = state?.players || [];
  const me         = players.find(p => p.id === UCState.playerId);
  const isMeDead   = me?.alive === false;
  const allowSkip  = state?.settings?.allowSkipClue !== false;
  const myExisting = (state?.clues || []).find(c => c.playerId === UCState.playerId)
                  || (UCState.gameState?.clues || []).find?.(c => c.playerId === UCState.playerId);

  if (isMeDead) {
    container.innerHTML = `<p class="uc-clue-watching">💀 You are eliminated — watching the clues.</p>`;
    return;
  }

  const isUpdate   = !!myExisting;
  const existingVal = isUpdate ? (myExisting.clue || '') : '';

  container.innerHTML = `
    <div class="uc-clue-my-turn">
      <h3>${isUpdate ? '✏️ Update your clue' : '🎤 Give your clue'}</h3>
      <p>One word or short phrase — don't say your word directly. You can ${isUpdate ? 'update it' : 'change it'} until time runs out.</p>
      ${isUpdate ? `<p class="uc-current-clue">Current: <strong>"${escHtml(existingVal || '(pass)')}"</strong></p>` : ''}
      <div class="uc-clue-form">
        <input type="text" id="uc-clue-field" class="uc-input"
          placeholder="${isUpdate ? 'New clue…' : 'Your clue…'}"
          maxlength="60" autocomplete="off"
          value="${escHtml(existingVal)}" />
        <button class="btn btn-primary" id="uc-btn-submit-clue">${isUpdate ? 'Update' : 'Submit'}</button>
        ${allowSkip ? `<button class="btn btn-ghost" id="uc-btn-skip-clue">${myExisting?.skipped ? '✓ Passed' : 'Pass'}</button>` : ''}
      </div>
    </div>
  `;

  const submitBtn = qs('#uc-btn-submit-clue');
  const field     = qs('#uc-clue-field');

  submitBtn?.addEventListener('click', () => {
    const val = (field?.value || '').trim();
    if (!val && !allowSkip) { toast('Please enter a clue.', 'error'); return; }
    getSocket().emit('uc_submit_clue', { roomCode: UCState.roomCode, clue: val });
    submitBtn.textContent = 'Updating…';
    submitBtn.disabled = true;
  });

  field?.addEventListener('keydown', e => {
    if (e.key === 'Enter') submitBtn?.click();
  });

  qs('#uc-btn-skip-clue')?.addEventListener('click', () => {
    getSocket().emit('uc_skip_clue', { roomCode: UCState.roomCode });
  });

  if (!isUpdate) setTimeout(() => field?.focus(), 50);
}

// ── Local-mode clue inputs (one per alive player) ──
function renderLocalClueInputs(state, container) {
  const players  = state?.players || UCState.gameState?.players || [];
  const clues    = state?.clues   || UCState.gameState?.clues   || [];
  const allowSkip = state?.settings?.allowSkipClue !== false;
  const alive    = players.filter(p => p.alive);

  container.innerHTML = `<h4 style="margin:0 0 10px;font-size:.85rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em">Give Your Clues</h4>`;

  alive.forEach(player => {
    const existing  = clues.find(c => c.playerId === player.id);
    const hasClued  = !!existing;
    const ptpPlayer = UCState.ptpPlayers.find(x => x.id === player.id);

    const wrap = document.createElement('div');
    wrap.className = `local-clue-row${hasClued ? ' clued' : ''}`;
    wrap.dataset.playerId = player.id;

    if (hasClued) {
      wrap.innerHTML = `
        <span class="lcr-name">${escHtml(player.name)}</span>
        <span class="lcr-clue">${existing.skipped ? '<em>passed</em>' : `"${escHtml(existing.clue)}"`}</span>
        <span class="lcr-done">✓</span>
      `;
    } else {
      wrap.innerHTML = `
        <span class="lcr-name">${escHtml(player.name)}</span>
        <div class="lcr-input-row">
          <button class="btn btn-ghost btn-sm lcr-peek-btn" data-pid="${escHtml(player.id)}" title="Peek word privately">👁 Peek</button>
          <input type="text" class="uc-input lcr-clue-input" placeholder="Clue…" maxlength="60" autocomplete="off" />
          <button class="btn btn-primary btn-sm lcr-submit-btn">Submit</button>
          ${allowSkip ? `<button class="btn btn-ghost btn-sm lcr-pass-btn">Pass</button>` : ''}
        </div>
      `;

      wrap.querySelector('.lcr-peek-btn')?.addEventListener('click', () => {
        showPtpPeek(player.id);
      });

      const input   = wrap.querySelector('.lcr-clue-input');
      const submit  = wrap.querySelector('.lcr-submit-btn');
      const passBtn = wrap.querySelector('.lcr-pass-btn');

      const doSubmit = (clue) => {
        getSocket().emit('uc_submit_clue', {
          roomCode: UCState.roomCode,
          clue,
          // In local mode the server uses socket.ucPlayerId which is player[0].
          // We need to send which player this clue is for.
          localPlayerId: player.id,
        });
        wrap.classList.add('clued');
        wrap.innerHTML = `
          <span class="lcr-name">${escHtml(player.name)}</span>
          <span class="lcr-clue">${clue ? `"${escHtml(clue)}"` : '<em>passed</em>'}</span>
          <span class="lcr-done">✓</span>
        `;
      };

      submit?.addEventListener('click', () => doSubmit((input?.value || '').trim()));
      input?.addEventListener('keydown', e => { if (e.key === 'Enter') doSubmit((input?.value || '').trim()); });
      passBtn?.addEventListener('click', () => doSubmit(''));
    }

    container.appendChild(wrap);
  });
}

// ── Voting Panel ──
function renderUcVotePanel(state) {
  // Show clues recap at top of voting panel
  const clueRecap = qs('#uc-voting-clues');
  if (clueRecap && state) {
    const clues = state.clues || [];
    clueRecap.innerHTML = `<h4>📋 Clues from this round</h4>`;
    if (clues.length === 0) {
      clueRecap.insertAdjacentHTML('beforeend', `<p style="color:var(--text-muted);font-size:.82rem">No clues were given.</p>`);
    } else {
      clues.forEach((c, i) => {
        const row = document.createElement('div');
        row.className = 'clue-entry';
        row.innerHTML = `
          <span class="ce-order">${i + 1}.</span>
          <span class="ce-name">${escHtml(c.playerName)}</span>
          ${c.skipped ? `<span class="ce-skip">— passed —</span>` : `<span class="ce-clue">"${escHtml(c.clue)}"</span>`}
        `;
        clueRecap.appendChild(row);
      });
    }
  }

  const area  = qs('#uc-vote-action-area');
  if (!area || !state) return;
  area.innerHTML = '';

  const players = state.players || [];
  const me      = players.find(p => p.id === UCState.playerId);
  const canVote = me?.alive;

  if (!canVote) {
    area.innerHTML = `<p style="color:var(--text-muted);font-size:.9rem">You are eliminated — watching the vote.</p>`;
    qs('#uc-btn-vote-skip')?.setAttribute('style', 'display:none');
    qs('#uc-host-vote-btn')?.classList.add('hidden');
    return;
  }

  qs('#uc-btn-vote-skip')?.removeAttribute('style');
  const targets = players.filter(p => p.alive && p.id !== UCState.playerId);

  // In local mode: show a "voting as:" selector for each alive player
  if (UCState.isLocalMode) {
    renderLocalVotePanel(area, players, state);
    return;
  }

  targets.forEach((p, i) => {
    const btn = document.createElement('button');
    btn.className   = 'vote-btn';
    btn.dataset.targetId = p.id;
    if (UCState.myVote === p.id) btn.classList.add('voted');
    btn.innerHTML = `
      <span class="v-avatar">${UC_AVATARS[i % UC_AVATARS.length]}</span>
      <span>${escHtml(p.name)}</span>
      <span class="v-count" style="display:none">0</span>
    `;
    btn.addEventListener('click', () => submitUcVote(p.id));
    area.appendChild(btn);
  });

  // Render tally if available
  if (state.voteTally) renderUcVoteTally(state.voteTally);
}

function renderUcVoteTally(tally) {
  const bar = qs('#uc-vote-tally-bar');
  if (!bar || !tally) return;
  bar.innerHTML = `<h4>🗳️ Current Votes</h4>`;
  const total = tally.totalAlive || 1;
  const entries = Object.values(tally.tally || {}).sort((a,b) => b.count - a.count);

  entries.forEach(entry => {
    const pct = Math.round(entry.count / total * 100);
    const row = document.createElement('div');
    row.className = 'tally-row';
    row.innerHTML = `
      <span class="tally-name">${escHtml(entry.targetName || '?')}</span>
      <div class="tally-bar-fill"><div class="tally-bar-inner" style="width:${pct}%"></div></div>
      <span class="tally-count">${entry.count}</span>
    `;
    bar.appendChild(row);
  });

  if (tally.skipCount > 0) {
    const row = document.createElement('div');
    row.className = 'tally-row';
    row.style.color = 'var(--text-muted)';
    row.innerHTML = `
      <span class="tally-name">Skip</span>
      <div class="tally-bar-fill"><div class="tally-bar-inner" style="width:${Math.round(tally.skipCount/total*100)}%;background:var(--text-muted)"></div></div>
      <span class="tally-count">${tally.skipCount}</span>
    `;
    bar.appendChild(row);
  }

  const summary = document.createElement('p');
  summary.style.cssText = 'font-size:.78rem;color:var(--text-muted);margin-top:6px';
  summary.textContent = `${tally.totalVoted} of ${tally.totalAlive} players voted.`;
  bar.appendChild(summary);
}

// ── Local-mode voting: each alive player casts their vote ──
function renderLocalVotePanel(area, players, state) {
  const alive = players.filter(p => p.alive);
  area.innerHTML = `<p style="font-size:.82rem;color:var(--text-muted);margin:0 0 12px">Each player votes in turn. Pass the phone around.</p>`;

  alive.forEach(voter => {
    const wrap = document.createElement('div');
    wrap.className = 'local-vote-row';
    wrap.dataset.voterId = voter.id;

    const targets = alive.filter(p => p.id !== voter.id);
    const opts = targets.map(t =>
      `<option value="${escHtml(t.id)}">${escHtml(t.name)}</option>`
    ).join('');

    wrap.innerHTML = `
      <span class="lvr-name">${escHtml(voter.name)}'s vote:</span>
      <div class="lvr-controls">
        <select class="uc-select lvr-select">
          <option value="">— choose —</option>
          ${opts}
          <option value="skip">Skip (no elim)</option>
        </select>
        <button class="btn btn-primary btn-sm lvr-vote-btn">Vote</button>
      </div>
      <span class="lvr-done hidden">✓</span>
    `;

    const sel    = wrap.querySelector('.lvr-select');
    const voteBtn = wrap.querySelector('.lvr-vote-btn');
    voteBtn?.addEventListener('click', () => {
      const target = sel?.value;
      if (!target) { toast('Pick someone to vote for.', 'error'); return; }
      getSocket().emit('uc_submit_vote', {
        roomCode: UCState.roomCode,
        targetId: target,
        localPlayerId: voter.id,
      });
      voteBtn.disabled = true;
      sel.disabled = true;
      wrap.querySelector('.lvr-done')?.classList.remove('hidden');
    });

    area.appendChild(wrap);
  });

  qs('#uc-btn-vote-skip')?.setAttribute('style', 'display:none');
}

function updateUcVoteButtons(tally) {
  qs('#uc-vote-action-area')?.querySelectorAll('.vote-btn').forEach(btn => {
    const entry  = tally?.tally?.[btn.dataset.targetId];
    const countEl = btn.querySelector('.v-count');
    if (countEl && entry) { countEl.style.display = ''; countEl.textContent = entry.count; }
    else if (countEl) countEl.style.display = 'none';
  });
}

// ── Vote Result ──
function renderUcVoteResult(result) {
  const area = qs('#uc-vote-result-content');
  if (!area) return;

  if (result.eliminated) {
    const p = result.eliminated;
    const roleLabel = p.roleMeta?.label || p.role || '';
    const roleEmoji = p.roleMeta?.emoji || '❓';
    area.innerHTML = `
      <div class="vote-result-card uc-eliminated">
        <span class="reveal-icon">${roleEmoji}</span>
        <h3>${escHtml(p.name)} was voted out!</h3>
        ${p.role ? `<p class="vote-result-role">They were the ${escHtml(roleLabel)}</p>` : ''}
        <p style="margin-top:10px;color:var(--text-secondary);font-size:.88rem">${escHtml(result.message)}</p>
      </div>
    `;
  } else {
    area.innerHTML = `
      <div class="vote-result-card uc-no-elim">
        <span class="reveal-icon">${result.isTie ? '⚖️' : '🗳️'}</span>
        <h3>${result.isTie ? 'It\'s a tie!' : 'No elimination'}</h3>
        <p style="margin-top:10px;color:var(--text-secondary);font-size:.88rem">${escHtml(result.message)}</p>
      </div>
    `;
  }
}

// ── Blank Guess Panel ──
function renderUcBlankGuessPanel(guesserName, isUndercover, isMe, deadline) {
  const title    = qs('#uc-guess-title');
  const subtitle = qs('#uc-guess-subtitle');
  const waiting  = qs('#uc-guess-waiting');
  const input    = qs('#uc-guess-input');
  const waitText = qs('#uc-guess-waiting-text');
  const promptTx = qs('#uc-guess-prompt-text');

  const role = isUndercover ? 'Impersonator' : 'Blank';
  if (title) title.textContent = isUndercover ? '🕵️ Impersonator\'s Last Chance' : '❓ Blank\'s Last Chance';
  if (subtitle) subtitle.textContent = `${escHtml(guesserName)} has 30 seconds to guess the civilian word.`;
  if (promptTx) promptTx.textContent = `What is the civilian word? (${role} guessing)`;

  if (isMe) {
    waiting?.classList.add('hidden');
    input?.classList.remove('hidden');
    setTimeout(() => qs('#uc-guess-field')?.focus(), 100);
  } else {
    waiting?.classList.remove('hidden');
    input?.classList.add('hidden');
    if (waitText) waitText.textContent = `Waiting for ${escHtml(guesserName)}'s guess…`;
  }
}

// ── Game Over ──
function renderUcGameOver(data) {
  const { winningTeam, message, players, wordA, wordB, categoryLabel, log } = data;
  const myTeam = UCState.myRoleMeta?.team || 'civilian';
  const iWon   = myTeam === winningTeam;

  const area = qs('#uc-game-over-content');
  if (!area) return;
  area.innerHTML = '';

  // Banner
  const bannerCls = {
    civilian:   'civilian-wins',
    undercover: 'undercover-wins',
    blank:      'blank-wins',
  }[winningTeam] || 'civilian-wins';

  const bannerEmoji = { civilian:'👤', undercover:'🕵️', blank:'❓' }[winningTeam] || '🏆';

  const banner = document.createElement('div');
  banner.className = `game-over-banner ${bannerCls}`;
  banner.innerHTML = `
    <span class="go-icon">${bannerEmoji}</span>
    <h2>${winningTeam.charAt(0).toUpperCase() + winningTeam.slice(1)} Wins!</h2>
    <p>${escHtml(message)}</p>
    ${iWon
      ? `<p style="margin-top:10px;font-weight:600">🎉 You won!</p>`
      : `<p style="margin-top:10px;color:var(--text-muted)">Better luck next time.</p>`}
  `;
  area.appendChild(banner);

  // Word reveal
  const wordReveal = document.createElement('div');
  wordReveal.className = 'uc-word-reveal-final';
  wordReveal.innerHTML = `
    <h4>The Words Were</h4>
    <div class="uc-final-words">
      <div class="uc-final-word-item civilian">
        <div class="ufw-label">👤 Civilian Word</div>
        <div class="ufw-word">${escHtml(wordA)}</div>
      </div>
      <div class="uc-final-word-item undercover">
        <div class="ufw-label">🕵️ Impersonator Word</div>
        <div class="ufw-word">${escHtml(wordB)}</div>
      </div>
    </div>
    ${categoryLabel ? `<p style="font-size:.78rem;color:var(--text-muted);margin-top:8px">Category: ${escHtml(categoryLabel)}</p>` : ''}
  `;
  area.appendChild(wordReveal);

  // Players grid
  const gridTitle = document.createElement('h3');
  gridTitle.style.cssText = 'font-family:var(--font-display);font-size:1rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:.08em;';
  gridTitle.textContent = 'Final Roles';
  area.appendChild(gridTitle);

  const grid = document.createElement('div');
  grid.className = 'final-players-grid';
  players.forEach(p => {
    const isWinner = p.team === winningTeam;
    const card = document.createElement('div');
    card.className = `final-player-card ${isWinner ? 'is-winner' : 'is-loser'}`;
    card.innerHTML = `
      <span class="fp-emoji">${p.roleMeta?.emoji || '❓'}</span>
      <span class="fp-name" title="${escHtml(p.name)}">${escHtml(p.name)}</span>
      <span class="fp-role">${escHtml(p.roleMeta?.label || p.role)}</span>
      <span class="fp-alive ${p.alive ? 'alive' : 'dead'}">${p.alive ? '● Alive' : '● Eliminated'}</span>
    `;
    grid.appendChild(card);
  });
  area.appendChild(grid);

  // Actions
  const actions = document.createElement('div');
  actions.className = 'game-over-actions';
  actions.innerHTML = `
    <button class="btn btn-primary" id="uc-btn-play-again">Play Again</button>
    <button class="btn btn-ghost"   id="uc-btn-go-home">Home</button>
  `;
  area.appendChild(actions);

  qs('#uc-btn-play-again')?.addEventListener('click', () => { clearUcSession(); showScreen('home'); });
  qs('#uc-btn-go-home')?.addEventListener('click',   () => { clearUcSession(); showScreen('home'); });

  // Event log
  if (log) renderUcEventLog(log);

  stopUcTimer();
  stopUcClueTimer();
  const timerVal = qs('#uc-timer-value');
  if (timerVal) timerVal.textContent = '--';
}

// ─────────────────────────────────────────────
// PLAYER LIST
// ─────────────────────────────────────────────
function renderUcPlayerList(players) {
  if (!players) return;
  const list = qs('#uc-game-player-list');
  if (!list) return;
  list.innerHTML = '';

  const alive = players.filter(p => p.alive).length;
  const aliveEl = qs('#uc-alive-count');
  if (aliveEl) aliveEl.textContent = `${alive} alive`;

  players.forEach((p, i) => {
    const isYou      = p.id === UCState.playerId;
    const roleReveal = p.role ? `uc-${p.role}-reveal` : '';
    const li = document.createElement('li');
    li.className = [
      'game-player-item',
      isYou          ? 'is-you'  : '',
      !p.alive        ? 'is-dead' : '',
      roleReveal,
    ].filter(Boolean).join(' ');
    li.dataset.playerId = p.id;

    const roleTag = p.role
      ? `<span class="gp-role-tag">${p.roleMeta?.emoji || ''} ${p.roleMeta?.label || ''}</span>`
      : '';
    const clueGiven = p.hasGivenClue
      ? `<span style="font-size:.65rem;color:var(--accent-green)">✓</span>`
      : '';

    li.innerHTML = `
      <span class="gp-avatar">${p.alive ? UC_AVATARS[i % UC_AVATARS.length] : '💀'}</span>
      <span class="gp-name">${escHtml(p.name)}</span>
      ${roleTag}
      ${clueGiven}
      ${isYou ? '<span class="gp-you-dot"></span>' : ''}
    `;
    list.appendChild(li);
  });

  // In local mode, add a 👁 peek button next to each alive player
  if (UCState.isLocalMode) injectLocalPeekButtons();
}

// ─────────────────────────────────────────────
// CHAT
// ─────────────────────────────────────────────
function setUcChatMode(phase, state) {
  const label  = qs('#uc-chat-mode-label');
  const input  = qs('#uc-chat-input');
  const btn    = qs('#uc-btn-chat-send');
  const isAlive = state?.players?.find(p => p.id === UCState.playerId)?.alive ?? true;

  // During clue giving: chat is allowed for discussion but we label it
  if (phase === 'uc_clue_giving') {
    if (label) label.textContent = '🤫 Listening…';
  } else if (!isAlive) {
    if (label) label.textContent = '👻 Ghost Chat';
    if (input) input.placeholder = 'Ghost chat (dead only)…';
  } else {
    if (label) label.textContent = '';
    if (input) input.placeholder = 'Type a message…';
  }
  if (input) input.disabled = false;
  if (btn)   btn.disabled   = false;
}

function addUcChatMessage(senderName, message, timestamp, isDeadChat) {
  const container = qs('#uc-chat-messages');
  if (!container) return;
  const msg = document.createElement('div');
  msg.className = `chat-msg${isDeadChat ? ' dead-chat' : ''}`;
  const time = timestamp ? formatTime(new Date(timestamp)) : '';
  msg.innerHTML = `
    <span class="chat-msg-sender">${escHtml(senderName)}</span>
    <span class="chat-msg-time">${time}</span>
    <br/>${escHtml(message)}
  `;
  container.appendChild(msg);
  container.scrollTop = container.scrollHeight;
}

function addUcSystemChat(message) {
  const container = qs('#uc-chat-messages');
  if (!container) return;
  const msg = document.createElement('div');
  msg.className = 'chat-msg system-msg';
  msg.textContent = message;
  container.appendChild(msg);
  container.scrollTop = container.scrollHeight;
}

// ─────────────────────────────────────────────
// EVENT LOG
// ─────────────────────────────────────────────
function renderUcEventLog(log) {
  const list = qs('#uc-event-log-list');
  if (!list) return;
  list.innerHTML = '';
  log.forEach(entry => {
    const li = document.createElement('li');
    li.className = 'log-item';
    li.innerHTML = `<span class="log-round">R${entry.round}</span>${escHtml(entry.message)}`;
    list.appendChild(li);
  });
}

// ─────────────────────────────────────────────
// PASS-THE-PHONE MODE
// ─────────────────────────────────────────────

/**
 * Kick off the sequential per-player word reveal for pass-the-phone mode.
 * UCState.ptpPlayers must already be populated from uc_game_started.
 */
function startPtpReveal() {
  UCState.ptpIndex = 0;
  bindPtpButtons();
  showPtpStep('hand');
  qs('#ptp-overlay')?.classList.remove('hidden');
  ptpUpdateHandStep();
}

function bindPtpButtons() {
  // Clone buttons to remove any stale listeners from previous games
  ['ptp-btn-ready','ptp-btn-lock','ptp-btn-next','ptp-btn-start-play',
   'ptp-btn-peek-ready','ptp-btn-peek-done'].forEach(id => {
    const el = qs(`#${id}`);
    if (el) {
      const clone = el.cloneNode(true);
      el.parentNode.replaceChild(clone, el);
    }
  });

  qs('#ptp-btn-ready')?.addEventListener('click', () => {
    showPtpStep('reveal');
    ptpPopulateReveal();
  });

  qs('#ptp-btn-lock')?.addEventListener('click', () => {
    showPtpStep('locked');
  });

  qs('#ptp-btn-next')?.addEventListener('click', () => {
    UCState.ptpIndex++;
    if (UCState.ptpIndex >= UCState.ptpPlayers.length) {
      showPtpStep('done');
    } else {
      showPtpStep('hand');
      ptpUpdateHandStep();
    }
  });

  qs('#ptp-btn-start-play')?.addEventListener('click', () => {
    qs('#ptp-overlay')?.classList.add('hidden');
    // In local mode show game board; timers are off so host controls pace
    const state = UCState.gameState;
    renderUcWordPill(null, null);
    renderUcPhasePanel(state.phase, state);
    if (state.phaseEndTime) startUcTimer(state.phaseEndTime);
  });

  // ── In-game peek (clue giving) ──
  qs('#ptp-btn-peek-ready')?.addEventListener('click', () => {
    showPtpStep('peek-reveal');
    ptpPopulatePeek();
  });

  qs('#ptp-btn-peek-done')?.addEventListener('click', () => {
    qs('#ptp-overlay')?.classList.add('hidden');
  });
}

function showPtpStep(step) {
  ['hand','reveal','locked','done','peek','peek-reveal'].forEach(s => {
    qs(`#ptp-step-${s}`)?.classList.toggle('hidden', s !== step);
  });
}

function ptpUpdateHandStep() {
  const p = UCState.ptpPlayers[UCState.ptpIndex];
  if (!p) return;
  if (qs('#ptp-player-name')) qs('#ptp-player-name').textContent = p.name;
}

function ptpPopulateReveal() {
  const p = UCState.ptpPlayers[UCState.ptpIndex];
  if (!p) return;

  const roleMeta = p.roleMeta || {};
  const isBlank  = p.role === 'blank';
  const isUC     = p.role === 'undercover';

  const badge   = qs('#ptp-role-badge');
  const wordBox = qs('#ptp-word-box');
  const wordEl  = qs('#ptp-word');
  const hintEl  = qs('#ptp-word-hint');

  if (isUC) {
    // Bold impersonator reveal — cannot be missed
    if (badge) {
      badge.innerHTML = `🕵️ <strong>YOU ARE THE IMPERSONATOR</strong>`;
      badge.className = 'ptp-role-badge ptp-role-undercover ptp-role-imp-large';
    }
    if (wordBox) {
      wordBox.classList.remove('ptp-word-box--blank');
      wordBox.classList.add('ptp-word-box--imp');
    }
    if (wordEl)  wordEl.textContent = p.word || '???';
    // Replace the static label with a warning label
    const labelEl = wordBox?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.innerHTML = '⚠️ Your CLUE word — <strong>NOT</strong> the real word';
    if (hintEl) {
      hintEl.innerHTML = `Civilians have a <strong>different word.</strong><br>Give vague clues and blend in — don't get caught!`;
      hintEl.style.color = 'var(--uc-undercover-color, #9b6dff)';
    }
  } else if (isBlank) {
    if (badge) {
      badge.textContent = `${roleMeta.emoji || '❓'} ${roleMeta.label || 'Blank'}`;
      badge.className   = 'ptp-role-badge ptp-role-blank';
    }
    if (wordBox) {
      wordBox.classList.add('ptp-word-box--blank');
      wordBox.classList.remove('ptp-word-box--imp');
    }
    if (wordEl)  wordEl.textContent = '???';
    const labelEl = wordBox?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.textContent = 'Your secret word';
    if (hintEl) {
      hintEl.textContent = 'You have no word. Listen to everyone\'s clues and blend in.';
      hintEl.style.color = '';
    }
  } else {
    // Civilian
    if (badge) {
      badge.textContent = `${roleMeta.emoji || '👤'} ${roleMeta.label || 'Civilian'}`;
      badge.className   = 'ptp-role-badge ptp-role-civilian';
    }
    if (wordBox) {
      wordBox.classList.remove('ptp-word-box--blank', 'ptp-word-box--imp');
    }
    if (wordEl)  wordEl.textContent = p.word || '???';
    const labelEl = wordBox?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.textContent = 'Your secret word';
    if (hintEl) {
      hintEl.textContent = 'Give a clue that hints at your word without saying it directly.';
      hintEl.style.color = '';
    }
  }
}

/**
 * Show a quick private word peek for a specific player during the game.
 * Used in local mode so each player can check their word before giving a clue.
 */
function showPtpPeek(playerId) {
  const p = UCState.ptpPlayers.find(x => x.id === playerId);
  if (!p) return;

  const nameEl = qs('#ptp-peek-name');
  if (nameEl) nameEl.textContent = p.name;

  // Store which player is peeking for ptpPopulatePeek
  UCState._peekPlayerId = playerId;

  showPtpStep('peek');
  qs('#ptp-overlay')?.classList.remove('hidden');
}

function ptpPopulatePeek() {
  const p = UCState.ptpPlayers.find(x => x.id === UCState._peekPlayerId);
  if (!p) return;

  const wordEl = qs('#ptp-peek-word');
  const hintEl = qs('#ptp-peek-hint');
  const box    = qs('#ptp-peek-word-box');

  const isBlank = p.role === 'blank';
  const isUC    = p.role === 'undercover';

  if (isUC) {
    if (box)    { box.classList.remove('ptp-word-box--blank'); box.classList.add('ptp-word-box--imp'); }
    if (wordEl) wordEl.textContent = p.word || '???';
    // Replace the static label
    const labelEl = box?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.innerHTML = '⚠️ Your CLUE word — <strong>NOT</strong> the real word';
    if (hintEl) {
      hintEl.innerHTML = `You are the <strong>Impersonator</strong>. Civilians have a different word.<br>Give a vague clue that fits both — don't reveal your secret!`;
      hintEl.style.color = 'var(--uc-undercover-color, #9b6dff)';
    }
  } else if (isBlank) {
    if (box)    { box.classList.add('ptp-word-box--blank'); box.classList.remove('ptp-word-box--imp'); }
    if (wordEl) wordEl.textContent = '???';
    const labelEl = box?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.textContent = 'Your secret word';
    if (hintEl) {
      hintEl.textContent = 'You have no word — bluff your way through!';
      hintEl.style.color = '';
    }
  } else {
    if (box)    { box.classList.remove('ptp-word-box--blank', 'ptp-word-box--imp'); }
    if (wordEl) wordEl.textContent = p.word || '???';
    const labelEl = box?.querySelector('.ptp-word-label');
    if (labelEl) labelEl.textContent = 'Your secret word';
    if (hintEl) {
      hintEl.textContent = 'Give a one-word clue without saying your word directly.';
      hintEl.style.color = '';
    }
  }
}

/**
 * In local mode, inject "Peek Word" buttons next to each player's clue input.
 * Called after renderMyClueInput when isLocalMode is true.
 */
function injectLocalPeekButtons() {
  if (!UCState.isLocalMode) return;
  const area = qs('#uc-game-player-list');
  if (!area) return;
  area.querySelectorAll('.game-player-item').forEach(li => {
    if (li.querySelector('.ptp-peek-btn')) return; // already added
    const pid = li.dataset.playerId;
    if (!pid) return;
    const p = UCState.ptpPlayers.find(x => x.id === pid);
    if (!p?.alive) return;
    const btn = document.createElement('button');
    btn.className = 'btn btn-ghost btn-sm ptp-peek-btn';
    btn.title = 'Peek your word privately';
    btn.textContent = '👁';
    btn.addEventListener('click', () => showPtpPeek(pid));
    li.appendChild(btn);
  });
}

// ─────────────────────────────────────────────
// SESSION PERSISTENCE
// ─────────────────────────────────────────────
function saveUcSession() {
  try {
    localStorage.setItem(UC_SESSION_KEY, JSON.stringify({
      playerId:    UCState.playerId,
      playerName:  UCState.playerName,
      roomCode:    UCState.roomCode,
      myWord:      UCState.myWord,      // saved so word survives refresh
      myRole:      UCState.myRole,
      isHost:      UCState.isHost,
      isLocalMode: UCState.isLocalMode,
      // ptpPlayers contains all words — only save in local mode where
      // all players share the device (single socket, no secrecy risk)
      ptpPlayers:  UCState.isLocalMode ? UCState.ptpPlayers : null,
      allPlayerIds: UCState.isLocalMode ? UCState.allPlayerIds : null,
    }));
  } catch (_) {}
}

function loadUcSession() {
  try {
    const raw = localStorage.getItem(UC_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

function clearUcSession() {
  UCState.playerId = UCState.playerName = UCState.roomCode = null;
  UCState.isHost = false; UCState.gameState = null;
  UCState.myRole = UCState.myRoleMeta = UCState.myWord = null;
  UCState.clueSubmitted = false; UCState.myVote = null;
  UCState.isLocalMode = false; UCState.ptpPlayers = []; UCState.allPlayerIds = [];
  try { localStorage.removeItem(UC_SESSION_KEY); } catch (_) {}
}

function attemptUcReconnect() {
  const session = loadUcSession();
  if (!session?.playerId || !session?.roomCode) return;

  // Restore everything that was saved — word is already here before the
  // socket connects, so uc_state_snapshot can't accidentally overwrite it
  UCState.playerId     = session.playerId;
  UCState.playerName   = session.playerName;
  UCState.roomCode     = session.roomCode;
  UCState.myWord       = session.myWord   || null;
  UCState.myRole       = session.myRole   || null;
  UCState.isHost       = session.isHost   || false;
  UCState.isLocalMode  = session.isLocalMode || false;
  UCState.ptpPlayers   = session.ptpPlayers  || [];
  UCState.allPlayerIds = session.allPlayerIds || [];

  // Show a subtle reconnecting indicator
  showConnectionBar('⏳ Reconnecting to game…');

  const doReconnect = () => {
    const s = getSocket();
    if (!s) { setTimeout(doReconnect, 100); return; }
    if (!s.connected) { setTimeout(doReconnect, 200); return; }
    s.emit('uc_join_room', {
      roomCode:   session.roomCode,
      playerName: session.playerName,
      playerId:   session.playerId,
    });
  };
  setTimeout(doReconnect, 200);
}

// ─────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────

/** Get the shared Socket.io socket (initialised by client.js) */
function getSocket() {
  return typeof State !== 'undefined' ? State.socket : null;
}

function ucSanitizeName(name) {
  return String(name || '').trim().replace(/[<>]/g, '').slice(0, 20);
}

function ucValidateName(name) {
  if (!name || name.length < 1 || name.length > 20) {
    showUcHomeError('Name must be 1–20 characters.');
    return false;
  }
  return true;
}

function showUcHomeError(msg) {
  const el = qs('#uc-home-error');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function clearUcHomeError() {
  const el = qs('#uc-home-error');
  if (el) { el.textContent = ''; el.classList.add('hidden'); }
}
