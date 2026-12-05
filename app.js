import { joinRoom, selfId } from 'https://esm.sh/trystero@0.22.0/nostr';

// Identificador único do app para isolar suas salas nos relays públicos Nostr
const APP_ID = 'dotshare-p2p-screen-v1';

// Servidores STUN públicos para ajudar na conexão P2P entre redes diferentes
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

// ==================== ELEMENTOS DO DOM ====================
const lobbyView = document.getElementById('lobby-view');
const roomView = document.getElementById('room-view');
const joinForm = document.getElementById('join-form');
const nicknameInput = document.getElementById('nickname-input');
const roomInput = document.getElementById('room-input');
const randomRoomBtn = document.getElementById('random-room-btn');

const roomCodeDisplay = document.getElementById('room-code-display');
const copyLinkBtn = document.getElementById('copy-link-btn');
const connectionStatusEl = document.getElementById('connection-status');
const toggleSidebarBtn = document.getElementById('toggle-sidebar-btn');
const peerCountEl = document.getElementById('peer-count');
const leaveRoomBtn = document.getElementById('leave-room-btn');

const emptyStage = document.getElementById('empty-stage');
const emptyStageHint = document.getElementById('empty-stage-hint');
const emptyShareBtn = document.getElementById('empty-share-btn');
const streamsGrid = document.getElementById('streams-grid');

const sidebar = document.getElementById('sidebar');
const participantsList = document.getElementById('participants-list');

const resolutionSelect = document.getElementById('resolution-select');
const fpsSelect = document.getElementById('fps-select');
const hintSelect = document.getElementById('hint-select');
const audioCheckbox = document.getElementById('audio-checkbox');

const shareBtn = document.getElementById('share-btn');
const switchWindowBtn = document.getElementById('switch-window-btn');
const stopShareBtn = document.getElementById('stop-share-btn');
const toastContainer = document.getElementById('toast-container');

// ==================== ESTADO DA APLICAÇÃO ====================
let room = null;
let sendProfile = null;
let sendStopShare = null;

let currentRoomId = null;
let currentName = '';

/** @type {Map<string, { id: string, name: string, isSharing: boolean }>} */
const peers = new Map();

/** Stream local da janela compartilhada */
let localStream = null;

/**
 * Referência aos cards de vídeo na tela (inclui 'local' e peerIds remotos)
 * Map<tileKey, { el: HTMLElement, video: HTMLVideoElement, statsInterval: number | null }>
 */
const streamTiles = new Map();
let pinnedTileKey = null;

// ==================== UTILITÁRIOS ====================

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function generateRoomCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let code = 'sala-';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function extractRoomFromUrl() {
  const match = window.location.pathname.match(/^\/sala\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1].toLowerCase();
  const params = new URLSearchParams(window.location.search);
  return (params.get('room') || '').toLowerCase();
}

function setConnectionStatus(connectedPeersCount) {
  connectionStatusEl.classList.remove(
    'status-connected',
    'status-reconnecting',
    'status-disconnected'
  );
  if (connectedPeersCount > 0) {
    connectionStatusEl.textContent = `P2P conectado (${connectedPeersCount + 1})`;
    connectionStatusEl.classList.add('status-connected');
  } else {
    connectionStatusEl.textContent = 'Aguardando amigos...';
    connectionStatusEl.classList.add('status-reconnecting');
  }
}

function renderParticipants() {
  participantsList.innerHTML = '';
  peerCountEl.textContent = String(peers.size);
  setConnectionStatus(Math.max(0, peers.size - 1));

  if (peers.size <= 1) {
    emptyStageHint.textContent =
      'Envie o link da sala para seus amigos entrarem — assim que conectarem, qualquer um pode compartilhar uma janela.';
  } else {
    emptyStageHint.textContent =
      'Amigos conectados! Clique abaixo para escolher uma janela específica ou aguarde seu amigo iniciar o compartilhamento.';
  }

  const sorted = Array.from(peers.values()).sort((a, b) => {
    if (a.id === selfId) return -1;
    if (b.id === selfId) return 1;
    if (a.isSharing !== b.isSharing) return a.isSharing ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  for (const peer of sorted) {
    const li = document.createElement('li');
    li.className = 'participant-item';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'participant-name';
    nameSpan.textContent = peer.name;
    li.appendChild(nameSpan);

    const tagsWrap = document.createElement('div');
    tagsWrap.style.display = 'flex';
    tagsWrap.style.gap = '6px';

    if (peer.isSharing) {
      const liveTag = document.createElement('span');
      liveTag.className = 'participant-tag tag-live';
      liveTag.textContent = 'Ao vivo';
      tagsWrap.appendChild(liveTag);
    }

    if (peer.id === selfId) {
      const youTag = document.createElement('span');
      youTag.className = 'participant-tag tag-you';
      youTag.textContent = 'Você';
      tagsWrap.appendChild(youTag);
    }

    li.appendChild(tagsWrap);
    participantsList.appendChild(li);
  }
}

function updateGridLayout() {
  const count = streamTiles.size;
  if (count === 0) {
    emptyStage.classList.remove('hidden');
    streamsGrid.classList.add('hidden');
    pinnedTileKey = null;
    return;
  }

  emptyStage.classList.add('hidden');
  streamsGrid.classList.remove('hidden');

  streamsGrid.classList.toggle('single-stream', count === 1);
  streamsGrid.classList.toggle('has-pinned', Boolean(pinnedTileKey && count > 1));

  for (const [key, tile] of streamTiles.entries()) {
    tile.el.classList.toggle('pinned', key === pinnedTileKey);
    const pinBtn = tile.el.querySelector('[data-action="pin"]');
    if (pinBtn) {
      pinBtn.classList.toggle('active', key === pinnedTileKey);
      pinBtn.classList.toggle('hidden', count <= 1);
    }
  }
}

function updateShareButtons() {
  const isSharing = Boolean(localStream);
  shareBtn.classList.toggle('hidden', isSharing);
  switchWindowBtn.classList.toggle('hidden', !isSharing);
  stopShareBtn.classList.toggle('hidden', !isSharing);
}

// ==================== CARDS DE VÍDEO ====================

function getPeerConnection(peerId) {
  if (!room || typeof room.getPeers !== 'function') return null;
  const map = room.getPeers();
  return map ? map[peerId] || null : null;
}

function createOrUpdateTile(tileKey, labelText, stream, { isLocal = false } = {}) {
  const existing = streamTiles.get(tileKey);
  if (existing) {
    if (existing.video.srcObject !== stream) {
      existing.video.srcObject = stream;
      existing.video.play().catch(() => {});
    }
    const labelEl = existing.el.querySelector('.stream-label-text');
    if (labelEl) labelEl.textContent = labelText;
    return existing;
  }

  const tile = document.createElement('div');
  tile.className = 'stream-tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = isLocal;
  video.srcObject = stream;
  tile.appendChild(video);

  // Topo: nome + stats
  const topOverlay = document.createElement('div');
  topOverlay.className = 'stream-overlay-top';

  const label = document.createElement('div');
  label.className = 'stream-label';
  const dot = document.createElement('span');
  dot.className = 'live-dot';
  const labelSpan = document.createElement('span');
  labelSpan.className = 'stream-label-text';
  labelSpan.textContent = labelText;
  label.append(dot, labelSpan);
  topOverlay.appendChild(label);

  const statsBox = document.createElement('div');
  statsBox.className = 'stats-box hidden';
  statsBox.textContent = 'Coletando...';
  topOverlay.appendChild(statsBox);

  tile.appendChild(topOverlay);

  // Barra de controles do vídeo
  const controls = document.createElement('div');
  controls.className = 'stream-controls';

  const leftGroup = document.createElement('div');
  leftGroup.className = 'stream-controls-group';

  const rightGroup = document.createElement('div');
  rightGroup.className = 'stream-controls-group';

  if (!isLocal) {
    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'tile-btn';
    muteBtn.textContent = 'Som: ON';

    const volumeSlider = document.createElement('input');
    volumeSlider.type = 'range';
    volumeSlider.className = 'volume-slider';
    volumeSlider.min = '0';
    volumeSlider.max = '1';
    volumeSlider.step = '0.05';
    volumeSlider.value = '1';
    volumeSlider.title = 'Volume da janela compartilhada';

    const syncAudioUi = () => {
      const muted = video.muted || video.volume === 0;
      muteBtn.textContent = muted ? 'Som: OFF' : 'Som: ON';
    };

    muteBtn.addEventListener('click', () => {
      video.muted = !video.muted;
      if (!video.muted && video.volume === 0) {
        video.volume = 1;
        volumeSlider.value = '1';
      }
      syncAudioUi();
    });

    volumeSlider.addEventListener('input', () => {
      const val = Number(volumeSlider.value);
      video.volume = val;
      video.muted = val === 0;
      syncAudioUi();
    });

    leftGroup.append(muteBtn, volumeSlider);

    // Tenta reproduzir com som; se o navegador bloquear autoplay, muta e exibe botão de ativar áudio
    const tryPlay = () => {
      const playPromise = video.play();
      if (playPromise !== undefined) {
        playPromise.catch(() => {
          video.muted = true;
          syncAudioUi();
          video.play().catch(() => {});

          if (!tile.querySelector('.unmute-banner')) {
            const unmuteBtn = document.createElement('button');
            unmuteBtn.type = 'button';
            unmuteBtn.className = 'unmute-banner';
            unmuteBtn.textContent = 'Clique para ativar o áudio';
            unmuteBtn.addEventListener('click', () => {
              video.muted = false;
              video.play().catch(() => {});
              syncAudioUi();
              unmuteBtn.remove();
            });
            tile.appendChild(unmuteBtn);
          }
        });
      }
    };

    video.addEventListener('loadedmetadata', tryPlay, { once: true });
    tryPlay();
  } else {
    const localNote = document.createElement('span');
    localNote.style.fontSize = '0.78rem';
    localNote.style.color = '#9aa3b8';
    localNote.textContent = 'Prévia local (sem eco)';
    leftGroup.appendChild(localNote);
  }

  // Botão de Foco
  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = 'tile-btn';
  pinBtn.dataset.action = 'pin';
  pinBtn.textContent = 'Focar';
  pinBtn.addEventListener('click', () => {
    pinnedTileKey = pinnedTileKey === tileKey ? null : tileKey;
    updateGridLayout();
  });
  rightGroup.appendChild(pinBtn);

  // Botão de Estatísticas (resolução, FPS e bitrate ao vivo)
  const tileRecord = { el: tile, video, statsInterval: null };
  if (!isLocal) {
    const statsBtn = document.createElement('button');
    statsBtn.type = 'button';
    statsBtn.className = 'tile-btn';
    statsBtn.textContent = 'Stats';

    let prevBytes = 0;
    let prevTimestamp = 0;

    statsBtn.addEventListener('click', () => {
      const showing = !statsBox.classList.contains('hidden');
      if (showing) {
        statsBox.classList.add('hidden');
        statsBtn.classList.remove('active');
        if (tileRecord.statsInterval) {
          clearInterval(tileRecord.statsInterval);
          tileRecord.statsInterval = null;
        }
        return;
      }

      statsBox.classList.remove('hidden');
      statsBtn.classList.add('active');
      prevBytes = 0;
      prevTimestamp = 0;

      const pollStats = async () => {
        const pc = getPeerConnection(tileKey);
        if (!pc || typeof pc.getStats !== 'function') {
          const w = video.videoWidth || 0;
          const h = video.videoHeight || 0;
          statsBox.textContent = w ? `${w}x${h}` : 'Aguardando vídeo...';
          return;
        }

        try {
          const report = await pc.getStats();
          let width = video.videoWidth || 0;
          let height = video.videoHeight || 0;
          let fps = 0;
          let bitrateKbps = 0;

          report.forEach((stat) => {
            if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
              if (stat.frameWidth) width = stat.frameWidth;
              if (stat.frameHeight) height = stat.frameHeight;
              if (stat.framesPerSecond) fps = Math.round(stat.framesPerSecond);

              if (prevTimestamp && stat.timestamp > prevTimestamp) {
                const deltaBytes = stat.bytesReceived - prevBytes;
                const deltaSec = (stat.timestamp - prevTimestamp) / 1000;
                bitrateKbps = Math.max(0, Math.round((deltaBytes * 8) / deltaSec / 1000));
              }
              prevBytes = stat.bytesReceived;
              prevTimestamp = stat.timestamp;
            }
          });

          const bitrateLabel =
            bitrateKbps >= 1000
              ? `${(bitrateKbps / 1000).toFixed(1)} Mbps`
              : `${bitrateKbps} kbps`;
          statsBox.textContent = `${width}x${height} • ${fps} FPS • ${bitrateLabel}`;
        } catch {
          statsBox.textContent = 'Stats indisponível';
        }
      };

      pollStats();
      tileRecord.statsInterval = setInterval(pollStats, 1500);
    });

    rightGroup.appendChild(statsBtn);
  }

  // Picture-in-Picture
  if (document.pictureInPictureEnabled && !isLocal) {
    const pipBtn = document.createElement('button');
    pipBtn.type = 'button';
    pipBtn.className = 'tile-btn';
    pipBtn.textContent = 'PiP';
    pipBtn.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement === video) {
          await document.exitPictureInPicture();
        } else {
          await video.requestPictureInPicture();
        }
      } catch {
        showToast('Não foi possível ativar o Picture-in-Picture.', 'error');
      }
    });
    rightGroup.appendChild(pipBtn);
  }

  // Tela cheia
  const fsBtn = document.createElement('button');
  fsBtn.type = 'button';
  fsBtn.className = 'tile-btn';
  fsBtn.textContent = 'Tela cheia';
  fsBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement === tile) {
        await document.exitFullscreen();
      } else {
        await tile.requestFullscreen();
      }
    } catch {
      showToast('Não foi possível abrir em tela cheia.', 'error');
    }
  });
  rightGroup.appendChild(fsBtn);

  video.addEventListener('dblclick', () => fsBtn.click());

  controls.append(leftGroup, rightGroup);
  tile.appendChild(controls);

  streamsGrid.appendChild(tile);
  streamTiles.set(tileKey, tileRecord);
  updateGridLayout();

  return tileRecord;
}

function removeTile(tileKey) {
  const tile = streamTiles.get(tileKey);
  if (!tile) return;

  if (tile.statsInterval) {
    clearInterval(tile.statsInterval);
  }
  tile.video.srcObject = null;
  tile.el.remove();
  streamTiles.delete(tileKey);

  if (pinnedTileKey === tileKey) {
    pinnedTileKey = null;
  }
  updateGridLayout();
}

// ==================== CAPTURA DE JANELA ====================

function buildDisplayConstraints() {
  const res = resolutionSelect.value;
  const fps = Number(fpsSelect.value) || 30;
  const includeAudio = audioCheckbox.checked;

  const video = {
    frameRate: { ideal: fps, max: fps },
  };

  if (res === '720') {
    video.width = { ideal: 1280, max: 1280 };
    video.height = { ideal: 720, max: 720 };
  } else if (res === '1080') {
    video.width = { ideal: 1920, max: 1920 };
    video.height = { ideal: 1080, max: 1080 };
  }

  return {
    video,
    audio: includeAudio
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        }
      : false,
    surfaceSwitching: 'include',
  };
}

function getTargetBitrate() {
  const res = resolutionSelect.value;
  const fps = Number(fpsSelect.value) || 30;
  if (res === '720') return fps >= 60 ? 4_000_000 : 2_500_000;
  if (res === '1080') return fps >= 60 ? 7_500_000 : 4_500_000;
  return 8_000_000;
}

async function applyBitrateToAllPeers() {
  if (!room || typeof room.getPeers !== 'function') return;
  const peerConnections = Object.values(room.getPeers());
  const maxBitrate = getTargetBitrate();

  for (const pc of peerConnections) {
    if (!pc || typeof pc.getSenders !== 'function') continue;
    const videoSender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!videoSender || !videoSender.getParameters) continue;

    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = maxBitrate;
      await videoSender.setParameters(params);
    } catch {
      // Alguns navegadores limitam alteração dinâmica de bitrate — ignoramos com segurança
    }
  }
}

async function captureWindowStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast(
      'Seu navegador bloqueou a captura de tela. Acesse via HTTPS ou localhost.',
      'error'
    );
    return null;
  }

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia(buildDisplayConstraints());
    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      try {
        videoTrack.contentHint = hintSelect.value;
      } catch {
        // Opcional
      }
    }
    return stream;
  } catch (err) {
    if (err.name !== 'AbortError' && err.name !== 'NotAllowedError') {
      showToast('Erro ao capturar janela: ' + err.message, 'error');
    }
    return null;
  }
}

async function startSharing() {
  if (localStream || !room) return;

  const stream = await captureWindowStream();
  if (!stream) return;

  localStream = stream;
  const [videoTrack] = localStream.getVideoTracks();
  if (videoTrack) {
    videoTrack.addEventListener('ended', () => {
      stopSharing();
    });
  }

  const selfPeer = peers.get(selfId);
  if (selfPeer) selfPeer.isSharing = true;
  renderParticipants();

  createOrUpdateTile('local', `${currentName} (Você)`, localStream, { isLocal: true });
  updateShareButtons();

  room.addStream(localStream);
  sendProfile({ name: currentName, isSharing: true });
  setTimeout(applyBitrateToAllPeers, 600);

  showToast('Compartilhamento iniciado!', 'success');
}

async function switchSharedWindow() {
  if (!localStream || !room) return;

  const newStream = await captureWindowStream();
  if (!newStream) return; // Usuário cancelou; mantém a janela atual

  const oldStream = localStream;
  room.removeStream(oldStream);
  oldStream.getTracks().forEach((track) => track.stop());

  localStream = newStream;
  const [videoTrack] = localStream.getVideoTracks();
  if (videoTrack) {
    videoTrack.addEventListener('ended', () => {
      stopSharing();
    });
  }

  createOrUpdateTile('local', `${currentName} (Você)`, localStream, { isLocal: true });
  room.addStream(localStream);
  setTimeout(applyBitrateToAllPeers, 600);

  showToast('Janela atualizada!', 'success');
}

function stopSharing({ notifyPeers = true } = {}) {
  if (!localStream) return;

  const oldStream = localStream;
  localStream = null;

  if (room) {
    try {
      room.removeStream(oldStream);
    } catch {
      // Ignora se a sala já estiver fechando
    }
  }

  oldStream.getTracks().forEach((track) => track.stop());
  removeTile('local');

  const selfPeer = peers.get(selfId);
  if (selfPeer) selfPeer.isSharing = false;
  renderParticipants();
  updateShareButtons();

  if (notifyPeers && sendStopShare && sendProfile) {
    sendStopShare({ stopped: true });
    sendProfile({ name: currentName, isSharing: false });
    showToast('Compartilhamento encerrado.');
  }
}

// ==================== SALA P2P (TRYSTERO) ====================

function enterRoom(roomId, rawName) {
  leaveRoom({ silent: true });

  currentRoomId = roomId;
  currentName = rawName || `Amigo-${selfId.slice(0, 4)}`;

  peers.clear();
  peers.set(selfId, {
    id: selfId,
    name: currentName,
    isSharing: false,
  });

  room = joinRoom(
    {
      appId: APP_ID,
      rtcConfig: RTC_CONFIG,
    },
    currentRoomId
  );

  // Canais leves de dados P2P para sincronizar apelido e estado da transmissão
  const [emitProfile, onProfile] = room.makeAction('profile');
  const [emitStopShare, onStopShare] = room.makeAction('stopShare');
  sendProfile = emitProfile;
  sendStopShare = emitStopShare;

  onProfile((data, peerId) => {
    const existing = peers.get(peerId) || {
      id: peerId,
      name: `Amigo-${peerId.slice(0, 4)}`,
      isSharing: false,
    };

    const prevName = existing.name;
    if (data && typeof data.name === 'string' && data.name.trim()) {
      existing.name = data.name.trim().slice(0, 24);
    }
    if (data && typeof data.isSharing === 'boolean') {
      existing.isSharing = data.isSharing;
    }
    peers.set(peerId, existing);
    renderParticipants();

    // Atualiza o nome no card de vídeo se o stream já estiver na tela
    const tile = streamTiles.get(peerId);
    if (tile && existing.name !== prevName) {
      const labelEl = tile.el.querySelector('.stream-label-text');
      if (labelEl) labelEl.textContent = existing.name;
    }
  });

  onStopShare((_data, peerId) => {
    const peer = peers.get(peerId);
    if (peer) {
      peer.isSharing = false;
      showToast(`${peer.name} parou de compartilhar.`);
    }
    removeTile(peerId);
    renderParticipants();
  });

  room.onPeerJoin((peerId) => {
    if (!peers.has(peerId)) {
      peers.set(peerId, {
        id: peerId,
        name: `Amigo-${peerId.slice(0, 4)}`,
        isSharing: false,
      });
    }
    renderParticipants();
    showToast('Um amigo entrou na sala!', 'success');

    // Envia nosso apelido/estado para o amigo que acabou de chegar
    sendProfile({ name: currentName, isSharing: Boolean(localStream) }, peerId);

    // Se já estamos compartilhando a janela, envia o stream automaticamente para o recém-chegado
    if (localStream) {
      room.addStream(localStream, peerId);
      setTimeout(applyBitrateToAllPeers, 600);
    }
  });

  room.onPeerLeave((peerId) => {
    const leftPeer = peers.get(peerId);
    peers.delete(peerId);
    removeTile(peerId);
    renderParticipants();
    if (leftPeer) {
      showToast(`${leftPeer.name} saiu da sala.`);
    }
  });

  room.onPeerStream((stream, peerId) => {
    const peer = peers.get(peerId) || {
      id: peerId,
      name: `Amigo-${peerId.slice(0, 4)}`,
      isSharing: true,
    };
    peer.isSharing = true;
    peers.set(peerId, peer);
    renderParticipants();

    createOrUpdateTile(peerId, peer.name, stream, { isLocal: false });

    // Caso o stream remoto encerre sem passar pelo canal de dados
    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        const currentTile = streamTiles.get(peerId);
        if (currentTile && currentTile.video.srcObject === stream) {
          removeTile(peerId);
          const p = peers.get(peerId);
          if (p) p.isSharing = false;
          renderParticipants();
        }
      });
    }
  });

  roomCodeDisplay.textContent = currentRoomId;
  lobbyView.classList.add('hidden');
  roomView.classList.remove('hidden');
  window.history.replaceState(null, '', `/sala/${currentRoomId}`);

  renderParticipants();
  updateShareButtons();
}

function leaveRoom({ silent = false } = {}) {
  stopSharing({ notifyPeers: !silent });

  for (const key of Array.from(streamTiles.keys())) {
    removeTile(key);
  }

  if (room) {
    try {
      room.leave();
    } catch {
      // Ignora erro ao sair
    }
    room = null;
  }

  sendProfile = null;
  sendStopShare = null;
  peers.clear();
  currentRoomId = null;

  if (!silent) {
    roomView.classList.add('hidden');
    lobbyView.classList.remove('hidden');
    window.history.replaceState(null, '', '/');
  }
}

// ==================== EVENTOS DA INTERFACE ====================

randomRoomBtn.addEventListener('click', () => {
  roomInput.value = generateRoomCode();
  roomInput.focus();
});

joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const rawRoom = roomInput.value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!rawRoom) {
    showToast('Digite um código de sala válido.', 'error');
    roomInput.focus();
    return;
  }

  const name = nicknameInput.value.trim();
  if (name) {
    localStorage.setItem('dotshare_nickname', name);
  }

  enterRoom(rawRoom, name);
});

copyLinkBtn.addEventListener('click', async () => {
  const shareUrl = `${window.location.origin}/sala/${currentRoomId}`;
  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('Link da sala copiado!', 'success');
  } catch {
    window.prompt('Copie o link da sala:', shareUrl);
  }
});

toggleSidebarBtn.addEventListener('click', () => {
  sidebar.classList.toggle('hidden');
});

leaveRoomBtn.addEventListener('click', () => leaveRoom());
shareBtn.addEventListener('click', startSharing);
emptyShareBtn.addEventListener('click', startSharing);
switchWindowBtn.addEventListener('click', switchSharedWindow);
stopShareBtn.addEventListener('click', () => stopSharing());

window.addEventListener('beforeunload', () => {
  if (room) {
    try {
      room.leave();
    } catch {
      // noop
    }
  }
});

// ==================== INICIALIZAÇÃO ====================

const savedNick = localStorage.getItem('dotshare_nickname');
if (savedNick) {
  nicknameInput.value = savedNick;
}

const urlRoom = extractRoomFromUrl();
roomInput.value = urlRoom || generateRoomCode();

if (window.innerWidth <= 820) {
  sidebar.classList.add('hidden');
}
