'use strict';

/**
 * VoiceMesh client.
 *
 * - Identity is entirely server-issued (HttpOnly cookie). The client never
 *   invents an ID.
 * - Voice is a full WebRTC mesh. The signaling server never sees media.
 * - A room snapshot plus deterministic "newcomer offers" keeps negotiation
 *   glare-free.
 */

(() => {
  const $ = (id) => document.getElementById(id);

  const ui = {
    lobby: $('lobby-view'),
    room: $('room-view'),
    connStatus: $('conn-status'),
    connLabel: $('conn-label'),

    lobbyAvatar: $('lobby-avatar'),
    lobbyName: $('lobby-name'),
    editNameBtn: $('edit-name-btn'),

    hostBtn: $('host-btn'),
    hostHint: $('host-hint'),

    joinForm: $('join-form'),
    joinCode: $('join-code'),
    joinBtn: $('join-btn'),
    joinHint: $('join-hint'),
    joinError: $('join-error'),

    inputSelect: $('input-select'),
    roomInputSelect: $('room-input-select'),
    outputSelect: $('output-select'),
    noiseSuppression: $('noise-suppression'),
    roomNoiseSuppression: $('room-noise-suppression'),
    noiseModeHint: $('noise-mode-hint'),
    micTestBtn: $('mic-test-btn'),
    lobbyMeter: $('lobby-meter'),
    deviceHint: $('device-hint'),

    brand: $('brand'),
    roomIdent: $('room-ident'),
    roomCode: $('room-code'),
    copyInviteBtn: $('copy-invite-btn'),
    leaveBtn: $('leave-btn'),
    leaveModal: $('leave-modal'),
    leaveCancelBtn: $('leave-cancel-btn'),
    leaveConfirmBtn: $('leave-confirm-btn'),

    memberList: $('member-list'),
    memberCount: $('member-count'),
    emptyHint: $('empty-hint'),

    micState: $('mic-state'),
    pttBtn: $('ptt-btn'),
    pttLabel: $('ptt-label'),
    pttSub: $('ptt-sub'),
    selfMeter: $('self-meter'),

    masterVolume: $('master-volume'),
    masterVolumeValue: $('master-volume-value'),
    roomOutputSelect: $('room-output-select'),
    outputHint: $('output-hint'),

    audioContainer: $('audio-container'),
    toast: $('toast'),
    nameModal: $('name-modal'),
    nameForm: $('name-form'),
    nameInput: $('name-input'),
    nameCancel: $('name-cancel'),
    nameError: $('name-error'),
    nameModalEyebrow: $('name-modal-eyebrow'),
    nameModalTitle: $('name-modal-title'),
    nameModalCopy: $('name-modal-copy'),

    audioUnlock: $('audio-unlock'),
    unlockAudioBtn: $('unlock-audio-btn'),
  };

  const segButtons = Array.from(document.querySelectorAll('.seg'));

  const STORAGE = {
    name: 'vm.name',
    input: 'vm.input',
    output: 'vm.output',
    room: 'vm.room',
  };

  // Public path the app is mounted at, always ending in "/" (e.g. /voicechat/).
  // A <base> tag is injected by index.html when a proxy exposes a subpath
  // without a trailing slash, so prefer it when present.
  const BASE_PATH = (() => {
    const baseElement = document.querySelector('base[href]');
    if (baseElement) {
      try {
        const baseUrl = new URL(baseElement.getAttribute('href'), location.href);
        if (baseUrl.origin === location.origin) {
          return baseUrl.pathname.endsWith('/')
            ? baseUrl.pathname
            : `${baseUrl.pathname}/`;
        }
      } catch {
        /* fall through */
      }
    }

    let path = location.pathname || '/';
    if (path.endsWith('/index.html')) path = path.slice(0, -'index.html'.length);
    if (!path.endsWith('/')) {
      const slash = path.lastIndexOf('/');
      path = slash >= 0 ? path.slice(0, slash + 1) : '/';
    }
    return path || '/';
  })();

  const RNNOISE_WORKLET_URL = `${BASE_PATH}vendor/rnnoise/rnnoise-worklet.js`;

  const DEFAULT_ICE = [
    {
      urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'],
    },
  ];

  const state = {
    ws: null,
    connected: false,
    reconnectTimer: null,
    reconnectDelay: 500,
    pingTimer: null,

    iceServers: DEFAULT_ICE,
    maxRoomSize: 20,

    selfId: null,
    room: null,
    resuming: false,

    localStream: null,
    rawStream: null,
    audioPipeline: null,
    noiseMode: 'off',
    peers: new Map(),
    pendingCandidates: new Map(),

    masterVolume: 1,
    mode: 'open',
    micOn: true,
    pttHeld: false,
    noiseSuppression: localStorage.getItem('vm.noiseSuppression') !== '0',
    leaveModalOpen: false,

    busy: false,
    pendingAction: null,
    pendingTimer: null,
    inviteCode: null,
    autoJoinCode: null,

    audioCtx: null,
    selfAnalyser: null,
    selfSource: null,
    meterRaf: 0,
    audioBlocked: false,

    nameModalOpen: false,
    inputDeviceId: localStorage.getItem(STORAGE.input) || 'default',
    outputDeviceId: localStorage.getItem(STORAGE.output) || 'default',
  };

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function firstNameLetter(name) {
    const chars = [...String(name || '').trim()];
    return chars.length ? chars[0].toUpperCase() : '?';
  }

  function formatCode(code) {
    const clean = String(code || '').replace(/\D/g, '');
    return clean.length === 6 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
  }

  function normalizeName(raw) {
    return String(raw ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
  }

  function isEditableTarget(target) {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target.isContentEditable
    );
  }

  let toastTimer = null;
  function toast(message, kind = 'info', duration = 4000) {
    ui.toast.textContent = message;
    ui.toast.classList.toggle('error', kind === 'error');
    ui.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), duration);
  }

  function micError(error) {
    switch (error?.name) {
      case 'NotAllowedError':
        return 'Microphone access was blocked. Allow mic permission for this site and try again.';
      case 'SecurityError':
        return 'Microphone access requires HTTPS or localhost. See the deploy notes.';
      case 'NotFoundError':
        return 'No microphone was found. Connect one and try again.';
      case 'NotReadableError':
        return 'The microphone is busy in another app. Close it and try again.';
      case 'OverconstrainedError':
        return 'That microphone is unavailable. Pick another input device.';
      case 'NotSupportedError':
        return 'This browser cannot capture audio.';
      default:
        return error?.message || 'Could not access the microphone.';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Display name                                                        */
  /* ------------------------------------------------------------------ */

  function getName() {
    return normalizeName(localStorage.getItem(STORAGE.name) || '');
  }

  function renderIdentity() {
    const name = getName();
    ui.lobbyName.textContent = name || 'Not set';
    ui.lobbyAvatar.textContent = name ? firstNameLetter(name) : '?';
  }

  function openNameModal({ firstRun = false } = {}) {
    state.nameModalOpen = true;
    ui.nameModal.classList.remove('hidden');
    ui.nameCancel.classList.toggle('hidden', firstRun);
    ui.nameModalEyebrow.textContent = firstRun ? 'Welcome' : 'Edit profile';
    ui.nameModalTitle.textContent = firstRun
      ? 'What should we call you?'
      : 'Change your display name';
    ui.nameModalCopy.textContent = firstRun
      ? 'Your name is saved in this browser. You can change it any time before you host or join.'
      : 'Pick a new name. Your cookie identity stays the same — only the label changes.';
    ui.nameError.classList.add('hidden');
    ui.nameInput.value = getName();
    window.setTimeout(() => ui.nameInput.focus(), 40);
  }

  function closeNameModal() {
    state.nameModalOpen = false;
    ui.nameModal.classList.add('hidden');
    ui.nameInput.blur();
  }

  function handleNameSubmit(event) {
    event.preventDefault();
    const name = normalizeName(ui.nameInput.value);
    if (!name) {
      ui.nameError.classList.remove('hidden');
      ui.nameInput.focus();
      return;
    }
    localStorage.setItem(STORAGE.name, name);
    renderIdentity();
    closeNameModal();
    updateLobbyState();
    toast(`Saved. You are “${name}”.`, 'info', 2400);
    maybeAutoJoin();
  }

  /* ------------------------------------------------------------------ */
  /* View + lobby state                                                  */
  /* ------------------------------------------------------------------ */

  function setView(view) {
    const inRoom = view === 'room';
    ui.lobby.classList.toggle('hidden', inRoom);
    ui.room.classList.toggle('hidden', !inRoom);
    ui.brand.classList.toggle('hidden', inRoom);
    ui.roomIdent.classList.toggle('hidden', !inRoom);
    ui.leaveBtn.classList.toggle('hidden', !inRoom);
    document.body.classList.toggle('in-room', inRoom);
    if (inRoom) {
      stopMicTest();
      window.scrollTo(0, 0);
    }
  }

  function setJoinError(message) {
    if (!message) {
      ui.joinError.textContent = '';
      ui.joinError.classList.add('hidden');
      return;
    }
    ui.joinError.textContent = message;
    ui.joinError.classList.remove('hidden');
  }

  function updateLobbyState() {
    const hasName = Boolean(getName());
    const code = ui.joinCode.value.replace(/\D/g, '');
    const ready = state.connected && hasName && !state.busy;

    ui.hostBtn.disabled = !ready;
    ui.joinBtn.disabled = !(ready && code.length === 6);

    if (!hasName) {
      ui.hostHint.textContent = 'Set a display name to start.';
      ui.joinHint.textContent = 'Set a display name to join.';
    } else if (!state.connected) {
      ui.hostHint.textContent = 'Connecting to the signaling server…';
      ui.joinHint.textContent = 'Connecting to the signaling server…';
    } else if (state.busy) {
      ui.hostHint.textContent = 'Opening room…';
      ui.joinHint.textContent = state.autoJoinCode
        ? `Joining room ${formatCode(state.autoJoinCode)}…`
        : 'Opening room…';
    } else {
      ui.hostHint.textContent = 'Your room code is generated instantly.';
      ui.joinHint.textContent =
        code.length === 6 ? 'Ready to join.' : 'Enter the 6-digit code.';
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    updateLobbyState();
  }

  function setConnUI(kind, label) {
    ui.connStatus.dataset.state = kind;
    ui.connLabel.textContent = label;
    ui.connStatus.title = label;
    ui.connStatus.setAttribute(
      'aria-label',
      `Connection status: ${label.toLowerCase()}`,
    );
    updateLobbyState();
  }

  /* ------------------------------------------------------------------ */
  /* WebSocket signaling                                                 */
  /* ------------------------------------------------------------------ */

  function wsUrl() {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BASE_PATH}ws`;
  }

  function connect() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;

    if (
      state.ws &&
      (state.ws.readyState === WebSocket.OPEN ||
        state.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    setConnUI('connecting', 'Connecting');

    let ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    state.ws = ws;

    ws.addEventListener('open', () => {
      if (ws !== state.ws) return;
      state.connected = true;
      state.reconnectDelay = 500;
      setConnUI('online', 'Connected');

      if (state.room) {
        state.resuming = true;
        armPendingTimeout();
        send({ t: 'join', code: state.room.code, name: getName() }, true);
      } else {
        updateLobbyState();
        maybeAutoJoin();
      }
    });

    ws.addEventListener('message', (event) => {
      if (ws !== state.ws) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleMessage(message);
    });

    ws.addEventListener('close', () => {
      if (ws !== state.ws) return;
      state.connected = false;
      state.ws = null;
      setConnUI('offline', 'Offline');
      const wasJoining = state.pendingAction === 'join';
      clearPendingTimeout();
      state.pendingAction = null;
      state.autoJoinCode = null;
      setBusy(false);
      if (wasJoining) {
        setJoinError('Connection lost while joining. Try again.');
      }

      if (state.room) {
        state.resuming = true;
        destroyAllPeers();
        toast('Connection lost. Reconnecting…', 'error', 3000);
      }
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      /* close follows */
    });
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    const delay = Math.min(5000, state.reconnectDelay);
    state.reconnectDelay = Math.min(5000, state.reconnectDelay * 1.7);
    state.reconnectTimer = window.setTimeout(() => {
      state.reconnectTimer = null;
      connect();
    }, delay);
  }

  function send(message, quiet = false) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(message));
      return true;
    }
    if (!quiet) toast('Not connected to the server yet.', 'error');
    return false;
  }

  function sendSignal(to, data, quiet = false) {
    return send({ t: 'signal', to, data }, quiet);
  }

  function armPendingTimeout() {
    clearPendingTimeout();
    state.pendingTimer = window.setTimeout(() => {
      state.pendingTimer = null;
      if (state.resuming) {
        state.resuming = false;
        toast('Could not rejoin the room.', 'error', 5000);
        leaveRoom({ notify: false });
        return;
      }
      const wasJoining = state.pendingAction === 'join';
      state.pendingAction = null;
      state.autoJoinCode = null;
      setBusy(false);
      const text = 'The server did not respond. Try again.';
      if (wasJoining) setJoinError(text);
      toast(text, 'error', 5000);
    }, 12000);
  }

  function clearPendingTimeout() {
    if (state.pendingTimer) {
      clearTimeout(state.pendingTimer);
      state.pendingTimer = null;
    }
  }

  function handleMessage(message) {
    switch (message.t) {
      case 'welcome':
        state.selfId = message.id;
        break;
      case 'room':
        onRoom(message.room);
        break;
      case 'member-joined':
        onMemberJoined(message.member);
        break;
      case 'member-online':
        onMemberOnline(message.id);
        break;
      case 'member-offline':
        onMemberOffline(message.id);
        break;
      case 'member-left':
        onMemberLeft(message.id);
        break;
      case 'host-changed':
        if (state.room) {
          state.room.hostId = message.hostId;
          renderMembers();
        }
        break;
      case 'signal':
        onSignal(message.from, message.data);
        break;
      case 'error':
        onServerError(message);
        break;
      case 'session-replaced':
        onSessionReplaced();
        break;
      case 'pong':
      case 'left':
      default:
        break;
    }
  }

  function onServerError(message) {
    state.autoJoinCode = null;

    if (state.pendingAction) {
      state.pendingAction = null;
      clearPendingTimeout();
      setBusy(false);
    }

    if (
      (message.code === 'ROOM_NOT_FOUND' || message.code === 'ROOM_CLOSED') &&
      state.room
    ) {
      state.resuming = false;
      leaveRoom({ notify: false });
      const text = message.message || 'That room is no longer available.';
      setJoinError(text);
      toast(text, 'error', 5000);
      return;
    }

    if (message.code === 'NAME_REQUIRED') {
      openNameModal({ firstRun: !getName() });
      return;
    }

    const joinErrorCodes = [
      'ROOM_NOT_FOUND',
      'ROOM_CLOSED',
      'ROOM_FULL',
      'BAD_CODE',
      'RATE_LIMITED',
    ];
    if (!state.room && joinErrorCodes.includes(message.code)) {
      setJoinError(message.message || 'Could not join that room.');
      return;
    }

    toast(message.message || 'The server rejected that request.', 'error', 5000);
  }

  function onSessionReplaced() {
    leaveRoom({ notify: false });
    toast('This session was opened in another tab.', 'error', 6000);
  }

  function openLeaveModal() {
    if (!state.room) return;
    state.leaveModalOpen = true;
    setPtt(false);
    ui.leaveModal.classList.remove('hidden');
    window.setTimeout(() => ui.leaveCancelBtn.focus(), 20);
  }

  function closeLeaveModal({ restoreFocus = true } = {}) {
    if (!state.leaveModalOpen) return;
    state.leaveModalOpen = false;
    ui.leaveModal.classList.add('hidden');
    if (restoreFocus && state.room) ui.leaveBtn.focus();
  }

  /* ------------------------------------------------------------------ */
  /* Room lifecycle                                                      */
  /* ------------------------------------------------------------------ */

  async function startHost() {
    if (state.busy) return;
    const name = getName();
    if (!name) return openNameModal({ firstRun: true });
    if (!state.connected) return toast('Still connecting to the server…', 'error');

    state.autoJoinCode = null;
    setJoinError('');
    setBusy(true);
    stopMicTest();
    try {
      await ensureMic();
      state.pendingAction = 'host';
      armPendingTimeout();
      if (!send({ t: 'create', name })) {
        state.pendingAction = null;
        clearPendingTimeout();
        setBusy(false);
      }
    } catch (error) {
      setBusy(false);
      toast(micError(error), 'error', 6000);
    }
  }

  async function startJoin(code, { auto = false } = {}) {
    if (state.busy) return;
    const name = getName();
    if (!name) {
      if (!auto) openNameModal({ firstRun: true });
      return;
    }

    const clean = String(code || '').replace(/\D/g, '');
    if (clean.length !== 6) {
      if (!auto) toast('Enter the 6-digit room code.', 'error');
      return;
    }
    if (!state.connected) {
      if (!auto) toast('Still connecting to the server…', 'error');
      return;
    }

    if (!auto) {
      state.autoJoinCode = null;
      setJoinError('');
    }

    setBusy(true);
    stopMicTest();
    try {
      await ensureMic();
      state.pendingAction = 'join';
      armPendingTimeout();
      if (!send({ t: 'join', code: clean, name })) {
        state.pendingAction = null;
        state.autoJoinCode = null;
        clearPendingTimeout();
        setBusy(false);
      }
    } catch (error) {
      state.autoJoinCode = null;
      setBusy(false);
      const text = micError(error);
      setJoinError(text);
      toast(text, 'error', 6000);
    }
  }

  function onRoom(room) {
    if (!room) return;

    clearPendingTimeout();
    state.pendingAction = null;
    state.resuming = false;
    state.autoJoinCode = null;
    state.inviteCode = null;
    setJoinError('');
    clearInviteParam();
    setBusy(false);

    state.room = room;
    state.selfId = room.selfId;
    if (Number.isFinite(room.maxSize)) state.maxRoomSize = room.maxSize;
    sessionStorage.setItem(STORAGE.room, room.code);

    setView('room');
    ui.roomCode.textContent = formatCode(room.code);

    // Drop any peer connections that are no longer valid.
    for (const peerId of [...state.peers.keys()]) {
      const member = room.members.find((entry) => entry.id === peerId);
      if (peerId === state.selfId || !member || !member.online) {
        destroyPeer(peerId);
      }
    }

    renderMembers();
    subscribeMeters();
    ensureAudioCtx();

    // The joiner / returning peer is always the offerer.
    for (const member of room.members) {
      if (member.id !== state.selfId && member.online) offerTo(member.id);
    }
  }

  function onMemberJoined(member) {
    if (!state.room || !member) return;
    if (!state.room.members.some((entry) => entry.id === member.id)) {
      state.room.members.push(member);
    }
    renderMembers();
    if (member.id !== state.selfId) toast(`${member.name} joined.`, 'info', 2400);
  }

  function onMemberOnline(id) {
    if (!state.room) return;
    const member = state.room.members.find((entry) => entry.id === id);
    if (!member) return;
    const wasOffline = !member.online;
    member.online = true;
    destroyPeer(id);
    renderMembers();
    if (wasOffline) toast(`${member.name} is back.`, 'info', 2400);
  }

  function onMemberOffline(id) {
    if (!state.room) return;
    const member = state.room.members.find((entry) => entry.id === id);
    if (!member) return;
    member.online = false;
    destroyPeer(id);
    renderMembers();
  }

  function onMemberLeft(id) {
    if (!state.room) return;
    const index = state.room.members.findIndex((entry) => entry.id === id);
    if (index === -1) return;
    const [member] = state.room.members.splice(index, 1);
    destroyPeer(id);
    renderMembers();
    if (member.id !== state.selfId) toast(`${member.name} left.`, 'info', 2400);
  }

  function leaveRoom({ notify = true } = {}) {
    clearPendingTimeout();
    state.pendingAction = null;
    closeLeaveModal({ restoreFocus: false });
    if (notify) send({ t: 'leave' }, true);

    cleanupRoom();
    setView('lobby');
    updateLobbyState();
  }

  function cleanupRoom() {
    destroyAllPeers();
    state.pendingCandidates.clear();
    stopMeters();

    if (state.audioCtx) {
      state.audioCtx.close().catch(() => {});
      state.audioCtx = null;
    }
    state.selfAnalyser = null;
    state.selfSource = null;

    releaseMicResources();

    state.room = null;
    state.resuming = false;
    state.pttHeld = false;
    state.micOn = true;
    state.audioBlocked = false;

    setAudioBlocked(false);
    sessionStorage.removeItem(STORAGE.room);
    ui.roomCode.textContent = '000 000';
    ui.selfMeter.style.width = '0%';
    updateMicUI();
  }

  /* ------------------------------------------------------------------ */
  /* Members UI                                                          */
  /* ------------------------------------------------------------------ */

  function memberStatus(member, selfId) {
    if (!member.online) {
      return { state: 'offline', label: 'Offline — reconnecting' };
    }
    if (member.id === selfId) {
      return { state: 'online', label: 'You are connected' };
    }

    const entry = state.peers.get(member.id);
    if (!entry) {
      return { state: 'connecting', label: 'Waiting for connection' };
    }

    switch (entry.pc.connectionState) {
      case 'connected':
        return { state: 'online', label: 'Connected' };
      case 'failed':
        return { state: 'offline', label: 'Connection failed' };
      case 'disconnected':
        return { state: 'connecting', label: 'Connection unstable' };
      default:
        return { state: 'connecting', label: 'Connecting' };
    }
  }

  function speakerIcon(muted) {
    return muted
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="m16 9 5 6M21 9l-5 6"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  }

  function buildMemberRow(member, selfId) {
    const isSelf = member.id === selfId;

    const row = document.createElement('li');
    row.className =
      'member' +
      (isSelf ? ' is-self' : '') +
      (member.online ? '' : ' is-offline');
    row.dataset.peerId = member.id;

    const main = document.createElement('div');
    main.className = 'member-main';

    const status = memberStatus(member, selfId);
    const statusDot = document.createElement('span');
    statusDot.className = 'status-dot';
    statusDot.dataset.state = status.state;
    statusDot.title = status.label;
    statusDot.setAttribute('role', 'img');
    statusDot.setAttribute('aria-label', status.label);

    const meta = document.createElement('div');
    meta.className = 'member-meta';

    const nameLine = document.createElement('div');
    nameLine.className = 'member-name';
    const nameText = document.createElement('span');
    nameText.className = 'name-text';
    nameText.textContent = member.name;
    nameLine.appendChild(nameText);
    if (isSelf) {
      const you = document.createElement('span');
      you.className = 'visually-hidden';
      you.textContent = ' (you)';
      nameLine.appendChild(you);
    }

    const level = document.createElement('div');
    level.className = 'member-level';
    const levelBar = document.createElement('span');
    level.appendChild(levelBar);

    meta.append(nameLine, level);
    main.append(statusDot, meta);

    if (!isSelf) {
      const entry = state.peers.get(member.id);
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = `icon-btn${entry?.muted ? ' is-off' : ''}`;
      muteBtn.title = entry?.muted ? 'Unmute for me' : 'Mute for me';
      muteBtn.setAttribute(
        'aria-label',
        entry?.muted ? `Unmute ${member.name}` : `Mute ${member.name}`,
      );
      muteBtn.innerHTML = speakerIcon(Boolean(entry?.muted));
      muteBtn.addEventListener('click', () => toggleRemoteMute(member.id));
      main.appendChild(muteBtn);
    }

    row.appendChild(main);
    return row;
  }

  function renderMembers() {
    if (!state.room) return;

    const selfId = state.room.selfId;
    const members = [...state.room.members].sort((a, b) => {
      if (a.id === selfId) return -1;
      if (b.id === selfId) return 1;
      return a.name.localeCompare(b.name);
    });

    ui.memberList.replaceChildren(
      ...members.map((member) => buildMemberRow(member, selfId)),
    );

    const online = state.room.members.filter((member) => member.online).length;
    ui.memberCount.textContent = `${online} / ${state.room.maxSize || state.maxRoomSize}`;
    ui.emptyHint.classList.toggle('hidden', state.room.members.length > 1);
  }

  /* ------------------------------------------------------------------ */
  /* WebRTC mesh                                                         */
  /* ------------------------------------------------------------------ */

  function createPeer(peerId) {
    const existing = state.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: state.iceServers });
    const entry = {
      pc,
      audio: null,
      analyser: null,
      source: null,
      remoteStream: null,
      candidates: [],
      muted: false,
      retried: false,
    };
    state.peers.set(peerId, entry);

    if (state.localStream) {
      for (const track of state.localStream.getAudioTracks()) {
        pc.addTrack(track, state.localStream);
      }
    } else {
      pc.addTransceiver('audio', { direction: 'sendrecv' });
    }

    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate) {
        sendSignal(
          peerId,
          { kind: 'candidate', candidate: event.candidate },
          true,
        );
      }
    });

    pc.addEventListener('track', (event) => {
      entry.remoteStream = event.streams[0] || new MediaStream([event.track]);
      attachRemoteAudio(peerId, entry);
      renderMembers();
    });

    pc.addEventListener('connectionstatechange', () => {
      renderMembers();
      if (
        pc.connectionState === 'failed' &&
        state.room &&
        !entry.retried &&
        state.selfId &&
        state.selfId < peerId
      ) {
        entry.retried = true;
        window.setTimeout(() => {
          if (!state.peers.has(peerId) || !state.room) return;
          destroyPeer(peerId);
          offerTo(peerId, true);
        }, 1200);
      }
    });

    const queued = state.pendingCandidates.get(peerId);
    if (queued && queued.length) {
      state.pendingCandidates.delete(peerId);
      entry.candidates.push(...queued);
    }

    return entry;
  }

  async function offerTo(peerId, restart = false) {
    if (!state.room || !peerId || peerId === state.selfId) return;

    let entry = state.peers.get(peerId);
    if (
      entry &&
      !restart &&
      (entry.pc.signalingState !== 'stable' || entry.pc.localDescription)
    ) {
      return;
    }
    if (!entry) entry = createPeer(peerId);

    try {
      const offer = await entry.pc.createOffer({ offerToReceiveAudio: true });
      await entry.pc.setLocalDescription(offer);
      sendSignal(
        peerId,
        { kind: 'offer', sdp: entry.pc.localDescription, restart },
        true,
      );
    } catch (error) {
      console.warn('VoiceMesh: offer failed', error);
    }
  }

  async function flushCandidates(entry) {
    const pending = entry.candidates.splice(0);
    for (const candidate of pending) {
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    }
  }

  async function handleOffer(from, data) {
    if (!state.room || !data?.sdp) return;

    let entry = state.peers.get(from);
    if (entry && (data.restart || entry.pc.signalingState !== 'stable')) {
      destroyPeer(from);
      entry = null;
    }
    if (!entry) entry = createPeer(from);

    try {
      await entry.pc.setRemoteDescription(data.sdp);
      await flushCandidates(entry);
      const answer = await entry.pc.createAnswer();
      await entry.pc.setLocalDescription(answer);
      sendSignal(from, { kind: 'answer', sdp: entry.pc.localDescription }, true);
      renderMembers();
    } catch (error) {
      console.warn('VoiceMesh: could not answer offer', error);
    }
  }

  async function handleAnswer(from, data) {
    const entry = state.peers.get(from);
    if (!entry || !data?.sdp) return;
    if (entry.pc.signalingState !== 'have-local-offer') return;

    try {
      await entry.pc.setRemoteDescription(data.sdp);
      await flushCandidates(entry);
      renderMembers();
    } catch (error) {
      console.warn('VoiceMesh: could not apply answer', error);
    }
  }

  async function handleCandidate(from, candidate) {
    if (!candidate) return;

    const entry = state.peers.get(from);
    if (!entry) {
      const list = state.pendingCandidates.get(from) || [];
      list.push(candidate);
      state.pendingCandidates.set(from, list);
      return;
    }

    if (entry.pc.remoteDescription?.type) {
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    } else {
      entry.candidates.push(candidate);
    }
  }

  async function onSignal(from, data) {
    if (!state.room || !from || !data) return;
    try {
      if (data.kind === 'offer') await handleOffer(from, data);
      else if (data.kind === 'answer') await handleAnswer(from, data);
      else if (data.kind === 'candidate') await handleCandidate(from, data.candidate);
    } catch (error) {
      console.warn('VoiceMesh: signal error', error);
    }
  }

  function destroyPeer(peerId) {
    const entry = state.peers.get(peerId);
    if (!entry) return;

    state.peers.delete(peerId);
    state.pendingCandidates.delete(peerId);

    try {
      entry.pc.close();
    } catch {
      /* ignore */
    }
    if (entry.source) {
      try {
        entry.source.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (entry.audio) {
      try {
        entry.audio.pause();
      } catch {
        /* ignore */
      }
      entry.audio.srcObject = null;
      entry.audio.remove();
    }
  }

  function destroyAllPeers() {
    for (const peerId of [...state.peers.keys()]) destroyPeer(peerId);
    state.pendingCandidates.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Remote audio / volume / output                                      */
  /* ------------------------------------------------------------------ */

  function tryPlayAudio(audio) {
    const result = audio.play();
    if (result && typeof result.catch === 'function') {
      result.catch(() => setAudioBlocked(true));
    }
  }

  function setAudioBlocked(blocked) {
    state.audioBlocked = blocked;
    ui.audioUnlock.classList.toggle('hidden', !blocked);
  }

  async function unlockAudio() {
    setAudioBlocked(false);
    if (state.audioCtx?.state === 'suspended') {
      try {
        await state.audioCtx.resume();
      } catch {
        /* ignore */
      }
    }
    if (micTest.audio) {
      try {
        await micTest.audio.play();
      } catch {
        /* ignore */
      }
    }
    for (const entry of state.peers.values()) {
      if (entry.audio) {
        try {
          await entry.audio.play();
        } catch {
          /* ignore */
        }
      }
    }
  }

  function attachRemoteAudio(peerId, entry) {
    if (!entry.remoteStream) return;

    if (!entry.audio) {
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.setAttribute('playsinline', '');
      audio.dataset.peerId = peerId;
      ui.audioContainer.appendChild(audio);
      entry.audio = audio;
    }

    entry.audio.srcObject = entry.remoteStream;
    entry.audio.muted = entry.muted;
    applyPeerVolume(entry);
    applyPeerSink(entry);
    tryPlayAudio(entry.audio);
    setupRemoteAnalyser(peerId, entry);
  }

  function applyPeerVolume(entry) {
    if (!entry.audio) return;
    entry.audio.volume = clamp(state.masterVolume, 0, 1);
  }

  function toggleRemoteMute(peerId) {
    const entry = state.peers.get(peerId);
    if (!entry) {
      toast('That person is not connected yet.', 'info', 2200);
      return;
    }
    entry.muted = !entry.muted;
    if (entry.audio) entry.audio.muted = entry.muted;
    renderMembers();
  }

  function setSinkSupported() {
    return 'setSinkId' in HTMLMediaElement.prototype;
  }

  function applyPeerSink(entry) {
    if (!entry.audio || !setSinkSupported()) return;
    const deviceId = state.outputDeviceId === 'default' ? '' : state.outputDeviceId;
    Promise.resolve(entry.audio.setSinkId(deviceId)).catch(() => {
      /* device may have disappeared */
    });
  }

  function applyOutputToAll() {
    for (const entry of state.peers.values()) applyPeerSink(entry);
  }

  async function changeOutputDevice(value) {
    state.outputDeviceId = value || 'default';
    localStorage.setItem(STORAGE.output, state.outputDeviceId);
    if (ui.outputSelect.value !== state.outputDeviceId) {
      ui.outputSelect.value = state.outputDeviceId;
    }
    if (ui.roomOutputSelect.value !== state.outputDeviceId) {
      ui.roomOutputSelect.value = state.outputDeviceId;
    }
    if (!setSinkSupported()) {
      toast('Speaker selection is not supported in this browser.', 'error', 4000);
      return;
    }

    if (micTest.audio) {
      const deviceId = state.outputDeviceId === 'default' ? '' : state.outputDeviceId;
      Promise.resolve(micTest.audio.setSinkId(deviceId)).catch(() => {});
    }
    applyOutputToAll();
  }

  /* ------------------------------------------------------------------ */
  /* Microphone capture / devices                                        */
  /* ------------------------------------------------------------------ */

  function audioConstraints(deviceId, noiseSuppression = state.noiseSuppression) {
    const audio = {
      echoCancellation: true,
      noiseSuppression: Boolean(noiseSuppression),
      autoGainControl: true,
    };
    if (deviceId && deviceId !== 'default') {
      audio.deviceId = { exact: deviceId };
    }
    return { audio, video: false };
  }

  function canUseRnnoise() {
    return Boolean(
      state.noiseSuppression &&
        window.AudioWorkletNode &&
        window.AudioContext &&
        window.WebAssembly &&
        navigator.mediaDevices?.getUserMedia,
    );
  }

  function waitForRnnoise(node, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        node.port.onmessage = null;
        reject(new Error('RNNoise startup timed out'));
      }, timeoutMs);

      node.port.onmessage = (event) => {
        if (event.data?.type === 'ready') {
          clearTimeout(timer);
          node.port.onmessage = null;
          resolve(event.data.mode || 'rnnoise');
        } else if (event.data?.type === 'error') {
          clearTimeout(timer);
          node.port.onmessage = null;
          reject(new Error(event.data.message || 'RNNoise failed'));
        }
      };
    });
  }

  async function createRnnoisePipeline(rawStream) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });

    try {
      await ctx.audioWorklet.addModule(RNNOISE_WORKLET_URL);
      const source = ctx.createMediaStreamSource(rawStream);
      const node = new AudioWorkletNode(ctx, 'voicemesh-rnnoise', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      const destination = ctx.createMediaStreamDestination();
      source.connect(node);
      node.connect(destination);

      await waitForRnnoise(node);
      if (ctx.state === 'suspended') await ctx.resume();
      if (ctx.state !== 'running') {
        throw new Error('Audio processing context did not start');
      }

      return { ctx, source, node, destination, stream: destination.stream };
    } catch (error) {
      try {
        await ctx.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  async function prepareMicrophone(deviceId) {
    const tryRnnoise = canUseRnnoise();
    let rawStream = null;

    if (tryRnnoise) {
      try {
        // Let RNNoise own the noise reduction; browser NS stays off here.
        rawStream = await navigator.mediaDevices.getUserMedia(
          audioConstraints(deviceId, false),
        );
        const pipeline = await createRnnoisePipeline(rawStream);
        state.noiseMode = 'rnnoise';
        return { rawStream, outgoing: pipeline.stream, pipeline };
      } catch (error) {
        console.warn(
          'VoiceMesh: RNNoise unavailable, falling back to browser suppression.',
          error,
        );
        if (rawStream) rawStream.getTracks().forEach((track) => track.stop());
        rawStream = null;
      }
    }

    const native = state.noiseSuppression;
    rawStream = await navigator.mediaDevices.getUserMedia(
      audioConstraints(deviceId, native),
    );
    state.noiseMode = native ? 'native' : 'off';
    return { rawStream, outgoing: rawStream, pipeline: null };
  }

  function updateNoiseModeHint() {
    if (!ui.noiseModeHint) return;
    if (state.noiseMode === 'rnnoise') {
      ui.noiseModeHint.textContent = 'RNNoise active — strong noise reduction.';
    } else if (state.noiseMode === 'native') {
      ui.noiseModeHint.textContent = 'Browser noise suppression active.';
    } else {
      ui.noiseModeHint.textContent = 'Noise reduction off.';
    }
  }

  function renderNoiseSetting() {
    if (ui.noiseSuppression) ui.noiseSuppression.checked = state.noiseSuppression;
    if (ui.roomNoiseSuppression) {
      ui.roomNoiseSuppression.checked = state.noiseSuppression;
    }
  }

  function stopMicResources(pipeline, rawStream, outgoingStream) {
    if (pipeline) {
      try {
        pipeline.node.port.postMessage({ type: 'destroy' });
      } catch {
        /* ignore */
      }
      try {
        pipeline.node.disconnect();
      } catch {
        /* ignore */
      }
      try {
        pipeline.source.disconnect();
      } catch {
        /* ignore */
      }
      try {
        pipeline.ctx.close();
      } catch {
        /* ignore */
      }
    }
    if (rawStream) rawStream.getTracks().forEach((track) => track.stop());
    if (outgoingStream && outgoingStream !== rawStream) {
      outgoingStream.getTracks().forEach((track) => track.stop());
    }
  }

  function releaseMicResources() {
    stopMicResources(state.audioPipeline, state.rawStream, state.localStream);
    state.rawStream = null;
    state.localStream = null;
    state.audioPipeline = null;
    state.noiseMode = 'off';
    updateNoiseModeHint();
  }

  async function ensureMic() {
    if (!window.isSecureContext) {
      const error = new Error('Insecure context');
      error.name = 'SecurityError';
      throw error;
    }
    if (
      state.localStream &&
      state.localStream.getAudioTracks().some((track) => track.readyState === 'live')
    ) {
      return state.localStream;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error('Microphone capture is not supported');
      error.name = 'NotSupportedError';
      throw error;
    }

    if (state.localStream) releaseMicResources();

    const prepared = await prepareMicrophone(state.inputDeviceId);
    state.rawStream = prepared.rawStream;
    state.localStream = prepared.outgoing;
    state.audioPipeline = prepared.pipeline;
    ensureAudioCtx();
    setupSelfAnalyser();
    applyMicState();
    updateNoiseModeHint();
    await refreshDevices();
    return state.localStream;
  }

  async function replaceMicStream(deviceId) {
    const prepared = await prepareMicrophone(deviceId);
    const newTrack = prepared.outgoing.getAudioTracks()[0];
    if (!newTrack) {
      stopMicResources(prepared.pipeline, prepared.rawStream, prepared.outgoing);
      throw new Error('No audio track from selected device');
    }

    try {
      for (const entry of state.peers.values()) {
        const sender = entry.pc
          .getSenders()
          .find((candidate) => candidate.track?.kind === 'audio');
        if (sender) await sender.replaceTrack(newTrack);
        else entry.pc.addTrack(newTrack, prepared.outgoing);
      }
    } catch (error) {
      stopMicResources(prepared.pipeline, prepared.rawStream, prepared.outgoing);
      throw error;
    }

    const oldPipeline = state.audioPipeline;
    const oldRaw = state.rawStream;
    const oldOutgoing = state.localStream;

    state.rawStream = prepared.rawStream;
    state.localStream = prepared.outgoing;
    state.audioPipeline = prepared.pipeline;
    newTrack.enabled = currentMicEnabled();

    stopMicResources(oldPipeline, oldRaw, oldOutgoing);
    setupSelfAnalyser();
    updateNoiseModeHint();
    await refreshDevices();
  }

  async function switchInputDevice(deviceId) {
    if (!state.localStream || !state.room) return;
    try {
      await replaceMicStream(deviceId);
      toast('Microphone changed.', 'info', 2200);
    } catch (error) {
      toast(micError(error), 'error', 5000);
    }
  }

  async function setNoiseSuppression(enabled) {
    state.noiseSuppression = Boolean(enabled);
    localStorage.setItem(
      'vm.noiseSuppression',
      state.noiseSuppression ? '1' : '0',
    );
    renderNoiseSetting();

    if (micTest.stream) {
      stopMicTest();
      startMicTest();
    }

    if (!state.localStream || !state.room) return;

    try {
      await replaceMicStream(state.inputDeviceId);
      const label =
        state.noiseMode === 'rnnoise'
          ? 'Strong noise reduction (RNNoise) on.'
          : state.noiseMode === 'native'
            ? 'Browser noise suppression on.'
            : 'Noise reduction off.';
      toast(label, 'info', 2600);
    } catch (error) {
      toast(micError(error), 'error', 5000);
    }
  }

  function changeInputDevice(deviceId) {
    state.inputDeviceId = deviceId || 'default';
    localStorage.setItem(STORAGE.input, state.inputDeviceId);

    if (ui.inputSelect.value !== state.inputDeviceId) {
      ui.inputSelect.value = state.inputDeviceId;
    }
    if (ui.roomInputSelect.value !== state.inputDeviceId) {
      ui.roomInputSelect.value = state.inputDeviceId;
    }

    if (state.localStream && state.room) {
      switchInputDevice(state.inputDeviceId);
    } else if (micTest.stream) {
      stopMicTest();
      startMicTest();
    }
  }

  function populateSelect(select, devices, selected, fallbackPrefix) {
    const wanted = selected || select.value || 'default';
    select.replaceChildren();

    const defaultOption = document.createElement('option');
    defaultOption.value = 'default';
    defaultOption.textContent = 'System default';
    select.appendChild(defaultOption);

    devices.forEach((device, index) => {
      if (!device.deviceId || device.deviceId === 'default') return;
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label || `${fallbackPrefix} ${index + 1}`;
      select.appendChild(option);
    });

    const hasWanted = Array.from(select.options).some(
      (option) => option.value === wanted,
    );
    select.value = hasWanted ? wanted : 'default';
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      ui.deviceHint.textContent = 'This browser does not expose audio devices.';
      return;
    }

    let devices;
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {
      return;
    }

    const inputs = devices.filter((device) => device.kind === 'audioinput');
    const outputs = devices.filter((device) => device.kind === 'audiooutput');

    populateSelect(ui.inputSelect, inputs, state.inputDeviceId, 'Microphone');
    state.inputDeviceId = ui.inputSelect.value;
    populateSelect(ui.roomInputSelect, inputs, state.inputDeviceId, 'Microphone');
    state.inputDeviceId = ui.roomInputSelect.value;
    localStorage.setItem(STORAGE.input, state.inputDeviceId);

    populateSelect(ui.outputSelect, outputs, state.outputDeviceId, 'Speaker');
    state.outputDeviceId = ui.outputSelect.value;
    localStorage.setItem(STORAGE.output, state.outputDeviceId);

    populateSelect(ui.roomOutputSelect, outputs, state.outputDeviceId, 'Speaker');

    const sink = setSinkSupported();
    ui.outputSelect.disabled = !sink;
    ui.roomOutputSelect.disabled = !sink;
    ui.outputHint.textContent = sink
      ? 'Master volume applies to everyone in the room.'
      : 'Speaker selection needs Chrome or Edge. Master volume still works.';

    const labelsVisible = [...inputs, ...outputs].some((device) => device.label);
    if (micTest.stream) {
      ui.deviceHint.textContent =
        'Listening… you should hear your mic. Use headphones to avoid feedback. Test stops after 15 seconds.';
    } else {
      ui.deviceHint.textContent = labelsVisible
        ? 'Pick a device, or test your mic before joining.'
        : 'Grant mic access to reveal full device names.';
    }
  }

  const micTest = {
    stream: null,
    ctx: null,
    source: null,
    analyser: null,
    audio: null,
    raf: 0,
    timer: null,
  };

  async function startMicTest() {
    if (micTest.stream) {
      stopMicTest();
      return;
    }
    if (!window.isSecureContext) {
      toast('Mic test needs HTTPS or localhost.', 'error', 5000);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      toast('This browser cannot capture audio.', 'error', 5000);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        audioConstraints(state.inputDeviceId),
      );
      micTest.stream = stream;

      const Ctx = window.AudioContext || window.webkitAudioContext;
      micTest.ctx = new Ctx({ latencyHint: 'interactive' });
      if (micTest.ctx.state === 'suspended') {
        await micTest.ctx.resume();
      }

      micTest.source = micTest.ctx.createMediaStreamSource(stream);
      micTest.analyser = micTest.ctx.createAnalyser();
      micTest.analyser.fftSize = 512;
      micTest.source.connect(micTest.analyser);

      // Local monitoring through an audio element so playback uses the
      // selected speaker (and is not dependent on AudioContext routing).
      micTest.audio = document.createElement('audio');
      micTest.audio.autoplay = true;
      micTest.audio.setAttribute('playsinline', '');
      micTest.audio.srcObject = stream;
      micTest.audio.volume = 0.9;
      ui.audioContainer.appendChild(micTest.audio);

      // Start playback synchronously with the click so autoplay policy does
      // not block the monitor, then route it to the selected speaker.
      const playResult = micTest.audio.play().then(
        () => true,
        () => false,
      );

      if (setSinkSupported()) {
        const deviceId = state.outputDeviceId === 'default' ? '' : state.outputDeviceId;
        try {
          await micTest.audio.setSinkId(deviceId);
        } catch {
          /* fall back to the system default */
        }
      }

      setAudioBlocked(!(await playResult));

      ui.micTestBtn.textContent = 'Stop test';

      const loop = () => {
        micTest.raf = requestAnimationFrame(loop);
        const level = readLevel(micTest.analyser);
        ui.lobbyMeter.style.width = `${levelToPercent(level)}%`;
      };
      loop();

      micTest.timer = window.setTimeout(stopMicTest, 15000);
      await refreshDevices();
    } catch (error) {
      toast(micError(error), 'error', 6000);
      stopMicTest();
    }
  }

  function stopMicTest() {
    if (micTest.timer) clearTimeout(micTest.timer);
    if (micTest.raf) cancelAnimationFrame(micTest.raf);

    if (micTest.stream) {
      micTest.stream.getTracks().forEach((track) => track.stop());
    }
    if (micTest.source) {
      try {
        micTest.source.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (micTest.audio) {
      try {
        micTest.audio.pause();
      } catch {
        /* ignore */
      }
      micTest.audio.srcObject = null;
      micTest.audio.remove();
    }
    if (micTest.ctx) micTest.ctx.close().catch(() => {});

    micTest.stream = null;
    micTest.ctx = null;
    micTest.source = null;
    micTest.analyser = null;
    micTest.audio = null;
    micTest.raf = 0;
    micTest.timer = null;

    ui.lobbyMeter.style.width = '0%';
    ui.micTestBtn.textContent = 'Test mic';
    setAudioBlocked(false);
    refreshDevices();
  }

  /* ------------------------------------------------------------------ */
  /* Mic state / PTT                                                     */
  /* ------------------------------------------------------------------ */

  function currentMicEnabled() {
    return state.mode === 'open' ? state.micOn : state.pttHeld;
  }

  function applyMicState() {
    const enabled = currentMicEnabled();
    if (state.localStream) {
      state.localStream
        .getAudioTracks()
        .forEach((track) => {
          track.enabled = enabled;
        });
    }
    updateMicUI();
  }

  function updateMicUI() {
    for (const button of segButtons) {
      button.classList.toggle('active', button.dataset.mode === state.mode);
    }

    let label;
    let sub;
    let stateLabel;
    let live = false;

    if (state.mode === 'ptt') {
      live = state.pttHeld;
      label = live ? 'Talking…' : 'Hold to talk';
      sub = live ? 'Mic is live' : 'Hold Space or this button';
      stateLabel = live ? 'Live' : 'PTT';
    } else {
      live = state.micOn;
      label = live ? 'Mute microphone' : 'Unmute microphone';
      sub = live ? 'Tap to mute' : 'Mic is muted';
      stateLabel = live ? 'Live' : 'Muted';
    }

    ui.pttBtn.classList.toggle('is-live', live);
    ui.pttLabel.textContent = label;
    ui.pttSub.textContent = sub;
    ui.micState.textContent = stateLabel;
    ui.micState.classList.toggle('is-live', live);
    ui.micState.classList.toggle('is-muted', !live);
  }

  function setMode(mode) {
    if (mode !== 'open' && mode !== 'ptt') return;
    state.mode = mode;
    state.pttHeld = false;
    if (mode === 'open') state.micOn = true;
    applyMicState();
  }

  function setPtt(held) {
    if (state.mode !== 'ptt' || !state.room) return;
    if (state.pttHeld === held) return;
    state.pttHeld = held;
    applyMicState();
  }

  /* ------------------------------------------------------------------ */
  /* Audio context / meters                                              */
  /* ------------------------------------------------------------------ */

  function ensureAudioCtx() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      state.audioCtx = new Ctx();
    }
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function setupSelfAnalyser() {
    const ctx = ensureAudioCtx();
    if (!ctx || !state.localStream) return;
    if (state.selfSource) {
      try {
        state.selfSource.disconnect();
      } catch {
        /* ignore */
      }
    }
    state.selfSource = ctx.createMediaStreamSource(state.localStream);
    state.selfAnalyser = ctx.createAnalyser();
    state.selfAnalyser.fftSize = 512;
    state.selfSource.connect(state.selfAnalyser);
  }

  function setupRemoteAnalyser(peerId, entry) {
    const ctx = ensureAudioCtx();
    if (!ctx || !entry.remoteStream || entry.analyser) return;
    try {
      entry.source = ctx.createMediaStreamSource(entry.remoteStream);
      entry.analyser = ctx.createAnalyser();
      entry.analyser.fftSize = 512;
      entry.source.connect(entry.analyser);
    } catch {
      /* ignore */
    }
  }

  const meterBuf = new Uint8Array(512);

  function readLevel(analyser) {
    if (!analyser) return 0;
    analyser.getByteTimeDomainData(meterBuf);
    let sum = 0;
    for (let index = 0; index < meterBuf.length; index += 1) {
      const sample = (meterBuf[index] - 128) / 128;
      sum += sample * sample;
    }
    return Math.sqrt(sum / meterBuf.length);
  }

  function levelToPercent(level) {
    if (!Number.isFinite(level) || level <= 0) return 0;
    return Math.min(100, Math.sqrt(level) * 180);
  }

  function subscribeMeters() {
    if (state.meterRaf) return;

    const loop = () => {
      state.meterRaf = requestAnimationFrame(loop);
      if (!state.room) return;

      const selfLevel = readLevel(state.selfAnalyser);
      ui.selfMeter.style.width = `${levelToPercent(selfLevel)}%`;

      for (const [peerId, entry] of state.peers) {
        const row = ui.memberList.querySelector(`[data-peer-id="${peerId}"]`);
        if (!row) continue;
        const level = readLevel(entry.analyser);
        const bar = row.querySelector('.member-level span');
        if (bar) bar.style.width = `${levelToPercent(level)}%`;
        row.classList.toggle('is-speaking', level > 0.035);
      }
    };

    loop();
  }

  function stopMeters() {
    if (state.meterRaf) cancelAnimationFrame(state.meterRaf);
    state.meterRaf = 0;
    ui.selfMeter.style.width = '0%';
  }

  /* ------------------------------------------------------------------ */
  /* Invite link / clipboard                                             */
  /* ------------------------------------------------------------------ */

  async function copyInvite() {
    if (!state.room) return;
    const url = `${location.origin}${BASE_PATH}?room=${state.room.code}`;

    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied.', 'info', 2200);
      return;
    } catch {
      /* fall through */
    }

    const temp = document.createElement('textarea');
    temp.value = url;
    temp.setAttribute('readonly', '');
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();

    try {
      document.execCommand('copy');
      toast('Invite link copied.', 'info', 2200);
    } catch {
      toast(url, 'info', 9000);
    }
    temp.remove();
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    ui.hostBtn.addEventListener('click', startHost);

    ui.joinForm.addEventListener('submit', (event) => {
      event.preventDefault();
      startJoin(ui.joinCode.value);
    });

    ui.joinCode.addEventListener('input', () => {
      const digits = ui.joinCode.value.replace(/\D/g, '').slice(0, 6);
      if (ui.joinCode.value !== digits) ui.joinCode.value = digits;
      setJoinError('');
      updateLobbyState();
    });

    ui.editNameBtn.addEventListener('click', () =>
      openNameModal({ firstRun: false }),
    );
    ui.nameForm.addEventListener('submit', handleNameSubmit);
    ui.nameCancel.addEventListener('click', closeNameModal);

    ui.micTestBtn.addEventListener('click', startMicTest);

    ui.inputSelect.addEventListener('change', () => {
      changeInputDevice(ui.inputSelect.value);
    });
    ui.roomInputSelect.addEventListener('change', () => {
      changeInputDevice(ui.roomInputSelect.value);
    });

    ui.noiseSuppression.addEventListener('change', () => {
      setNoiseSuppression(ui.noiseSuppression.checked);
    });
    ui.roomNoiseSuppression.addEventListener('change', () => {
      setNoiseSuppression(ui.roomNoiseSuppression.checked);
    });

    ui.outputSelect.addEventListener('change', () =>
      changeOutputDevice(ui.outputSelect.value),
    );
    ui.roomOutputSelect.addEventListener('change', () =>
      changeOutputDevice(ui.roomOutputSelect.value),
    );

    ui.masterVolume.addEventListener('input', () => {
      state.masterVolume = clamp(Number(ui.masterVolume.value) / 100, 0, 1);
      ui.masterVolumeValue.textContent = `${ui.masterVolume.value}%`;
      for (const entry of state.peers.values()) applyPeerVolume(entry);
    });

    ui.leaveBtn.addEventListener('click', openLeaveModal);
    ui.leaveCancelBtn.addEventListener('click', () => closeLeaveModal());
    ui.leaveConfirmBtn.addEventListener('click', () => {
      closeLeaveModal({ restoreFocus: false });
      leaveRoom();
    });
    ui.leaveModal.addEventListener('click', (event) => {
      if (event.target === ui.leaveModal) closeLeaveModal();
    });
    ui.copyInviteBtn.addEventListener('click', copyInvite);
    ui.unlockAudioBtn.addEventListener('click', unlockAudio);

    for (const button of segButtons) {
      button.addEventListener('click', () => setMode(button.dataset.mode));
    }

    ui.pttBtn.addEventListener('pointerdown', (event) => {
      if (state.mode !== 'ptt' || !state.room) return;
      event.preventDefault();
      try {
        ui.pttBtn.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      setPtt(true);
    });

    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      ui.pttBtn.addEventListener(type, () => setPtt(false));
    }

    ui.pttBtn.addEventListener('click', () => {
      if (state.mode !== 'open') return;
      state.micOn = !state.micOn;
      applyMicState();
    });

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.leaveModalOpen) {
        closeLeaveModal();
        return;
      }
      if (event.key === 'Escape' && state.nameModalOpen && getName()) {
        closeNameModal();
        return;
      }
      if (event.code !== 'Space' || event.repeat) return;
      if (event.key !== ' ' && event.code !== 'Space') return;
      if (
        !state.room ||
        state.mode !== 'ptt' ||
        state.nameModalOpen ||
        state.leaveModalOpen
      ) {
        return;
      }
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      setPtt(true);
    });

    window.addEventListener('keyup', (event) => {
      if (event.code !== 'Space') return;
      if (state.mode !== 'ptt') return;
      event.preventDefault();
      setPtt(false);
    });

    window.addEventListener('blur', () => setPtt(false));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) setPtt(false);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Config + boot                                                       */
  /* ------------------------------------------------------------------ */

  async function loadConfig() {
    try {
      const response = await fetch(`${BASE_PATH}api/config`, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;
      const config = await response.json();
      if (Array.isArray(config.iceServers) && config.iceServers.length) {
        state.iceServers = config.iceServers;
      }
      if (Number.isFinite(config.maxRoomSize)) {
        state.maxRoomSize = config.maxRoomSize;
      }
    } catch {
      /* defaults are fine */
    }
  }

  function readInvite() {
    try {
      const params = new URLSearchParams(location.search);
      const invite = (params.get('room') || '').replace(/\D/g, '');
      if (invite.length === 6) {
        ui.joinCode.value = invite;
        state.inviteCode = invite;
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function clearInviteParam() {
    try {
      const url = new URL(location.href);
      if (!url.searchParams.has('room')) return;
      url.searchParams.delete('room');
      const query = url.searchParams.toString();
      history.replaceState(
        {},
        '',
        `${url.pathname}${query ? `?${query}` : ''}${url.hash}`,
      );
    } catch {
      /* ignore */
    }
  }

  function maybeAutoJoin() {
    if (!state.inviteCode || state.room || state.busy) return;
    if (!state.connected || !getName()) return;

    const code = state.inviteCode;
    state.inviteCode = null;
    state.autoJoinCode = code;
    setJoinError('');
    startJoin(code, { auto: true });
  }

  function restorePreviousCode() {
    const previous = sessionStorage.getItem(STORAGE.room);
    sessionStorage.removeItem(STORAGE.room);
    if (previous && /^\d{6}$/.test(previous) && !ui.joinCode.value) {
      ui.joinCode.value = previous;
    }
  }

  function init() {
    const hadInvite = readInvite();
    if (!hadInvite) restorePreviousCode();

    renderIdentity();
    if (!getName()) openNameModal({ firstRun: true });

    bindEvents();
    renderNoiseSetting();
    updateLobbyState();
    updateMicUI();

    loadConfig().finally(connect);

    refreshDevices();
    if (navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
    }

    state.pingTimer = window.setInterval(() => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        send({ t: 'ping' }, true);
      }
    }, 20000);
  }

  init();
})();
