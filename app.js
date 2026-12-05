(() => {
  'use strict';

  // Brokers MQTT públicos via WebSocket seguro (WSS) — usados apenas para sinalização da sala
  const MQTT_BROKERS = [
    { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
    { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
  ];

  // Servidores STUN + TURN públicos gratuitos (OpenRelay / Metered) para atravessar CGNAT/NAT restrito
  const BASE_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:openrelay.metered.ca:80' },
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ];

  // Gera credenciais temporárias HMAC-SHA1 para o servidor TURN staticauth do OpenRelay
  async function generateStaticAuthTurnServers() {
    if (!window.crypto || !window.crypto.subtle) return [];
    try {
      const secret = 'openrelayprojectsecret';
      const expiry = Math.floor(Date.now() / 1000) + 86400;
      const username = `${expiry}:dotshare`;
      const enc = new TextEncoder();
      const key = await window.crypto.subtle.importKey(
        'raw',
        enc.encode(secret),
        { name: 'HMAC', hash: 'SHA-1' },
        false,
        ['sign']
      );
      const signature = await window.crypto.subtle.sign('HMAC', key, enc.encode(username));
      const bytes = new Uint8Array(signature);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const credential = btoa(binary);

      return [
        { urls: 'turn:staticauth.openrelay.metered.ca:80', username, credential },
        { urls: 'turn:staticauth.openrelay.metered.ca:443', username, credential },
        { urls: 'turn:staticauth.openrelay.metered.ca:443?transport=tcp', username, credential },
      ];
    } catch {
      return [];
    }
  }

  async function buildRtcConfig() {
    const iceServers = [...BASE_ICE_SERVERS];

    // Adiciona TURN personalizado se o usuário salvou no painel lateral
    const customUrl = (turnUrlInput?.value || '').trim();
    const customUser = (turnUserInput?.value || '').trim();
    const customPass = (turnPassInput?.value || '').trim();
    if (customUrl) {
      const serverObj = { urls: customUrl };
      if (customUser) serverObj.username = customUser;
      if (customPass) serverObj.credential = customPass;
      iceServers.unshift(serverObj);
    }

    const staticTurn = await generateStaticAuthTurnServers();
    iceServers.push(...staticTurn);

    return {
      iceServers,
      iceCandidatePoolSize: 4,
      iceTransportPolicy: forceRelayCheckbox?.checked ? 'relay' : 'all',
    };
  }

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

  const forceRelayCheckbox = document.getElementById('force-relay-checkbox');
  const turnUrlInput = document.getElementById('turn-url-input');
  const turnUserInput = document.getElementById('turn-user-input');
  const turnPassInput = document.getElementById('turn-pass-input');
  const saveTurnBtn = document.getElementById('save-turn-btn');

  let cachedRtcConfig = {
    iceServers: [...BASE_ICE_SERVERS],
    iceCandidatePoolSize: 4,
    iceTransportPolicy: 'all',
  };

  async function refreshRtcConfig() {
    cachedRtcConfig = await buildRtcConfig();
  }

  const shareBtn = document.getElementById('share-btn');
  const switchWindowBtn = document.getElementById('switch-window-btn');
  const stopShareBtn = document.getElementById('stop-share-btn');
  const toastContainer = document.getElementById('toast-container');

  // ==================== ESTADO DA APLICAÇÃO ====================
  const selfId =
    (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10));

  let mqttClient = null;
  let brokerIndex = 0;
  let brokerFallbackTimer = null;
  let heartbeatTimer = null;
  let cleanupTimer = null;
  let manualLeave = false;
  let activeBrokerName = '';

  let currentRoomId = null;
  let currentName = '';

  /** @type {Map<string, { id: string, name: string, isSharing: boolean, lastSeen: number }>} */
  const peers = new Map();

  /** Stream local da janela compartilhada */
  let localStream = null;

  /**
   * Conexões onde EU compartilho e o outro peer assiste
   * Map<viewerId, { pc: RTCPeerConnection, pendingCandidates: RTCIceCandidateInit[] }>
   */
  const outgoingPeers = new Map();

  /**
   * Conexões onde OUTRO peer compartilha e EU assisto
   * Map<sharerId, { pc: RTCPeerConnection, pendingCandidates: RTCIceCandidateInit[], remoteStream: MediaStream }>
   */
  const incomingPeers = new Map();

  /**
   * Cards de vídeo ativos ('local' e sharerIds remotos)
   * Map<tileKey, { el: HTMLElement, video: HTMLVideoElement, statusEl: HTMLElement | null, statsInterval: number | null }>
   */
  const streamTiles = new Map();
  let pinnedTileKey = null;

  // ==================== UTILITÁRIOS ====================

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
    el.textContent = message;
    toastContainer.appendChild(el);
    setTimeout(() => el.remove(), 3800);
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

  function setConnectionStatus(state, text) {
    connectionStatusEl.classList.remove(
      'status-connected',
      'status-reconnecting',
      'status-disconnected'
    );
    connectionStatusEl.textContent = text;
    if (state === 'connected') {
      connectionStatusEl.classList.add('status-connected');
    } else if (state === 'reconnecting') {
      connectionStatusEl.classList.add('status-reconnecting');
    } else {
      connectionStatusEl.classList.add('status-disconnected');
    }
  }

  function topicBroadcast() {
    return `dotshare/v2/${currentRoomId}/broadcast`;
  }

  function topicPeer(peerId) {
    return `dotshare/v2/${currentRoomId}/peer/${peerId}`;
  }

  function publishBroadcast(payload) {
    if (!mqttClient || !mqttClient.connected || !currentRoomId) return;
    mqttClient.publish(topicBroadcast(), JSON.stringify({ ...payload, from: selfId }));
  }

  function publishToPeer(targetId, payload) {
    if (!mqttClient || !mqttClient.connected || !currentRoomId || !targetId) return;
    mqttClient.publish(topicPeer(targetId), JSON.stringify({ ...payload, from: selfId }));
  }

  function renderParticipants() {
    participantsList.innerHTML = '';
    peerCountEl.textContent = String(peers.size);

    if (mqttClient && mqttClient.connected) {
      const others = Math.max(0, peers.size - 1);
      if (others > 0) {
        setConnectionStatus('connected', `Conectado (${peers.size} na sala)`);
      } else {
        setConnectionStatus('connected', `Sala ativa (${activeBrokerName})`);
      }
    }

    if (peers.size <= 1) {
      emptyStageHint.textContent =
        'Envie o link da sala para seu amigo entrar — assim que ele abrir o mesmo link, ele aparecerá na lista de participantes.';
    } else {
      emptyStageHint.textContent =
        'Amigos conectados na sala! Qualquer um pode clicar abaixo para compartilhar uma janela específica.';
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

  function setTileStatus(tileKey, text) {
    const tile = streamTiles.get(tileKey);
    if (!tile || !tile.statusEl) return;
    if (!text) {
      tile.statusEl.classList.add('hidden');
    } else {
      tile.statusEl.textContent = text;
      tile.statusEl.classList.remove('hidden');
    }
  }

  function createOrUpdateTile(tileKey, labelText, stream, { isLocal = false, pc = null } = {}) {
    const existing = streamTiles.get(tileKey);
    if (existing) {
      if (stream && existing.video.srcObject !== stream) {
        existing.video.srcObject = stream;
        existing.video.play().catch(() => {});
      }
      const labelEl = existing.el.querySelector('.stream-label-text');
      if (labelEl) labelEl.textContent = labelText;
      if (pc) existing.pc = pc;
      return existing;
    }

    const tile = document.createElement('div');
    tile.className = 'stream-tile';

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = isLocal;
    if (stream) video.srcObject = stream;
    tile.appendChild(video);

    let statusEl = null;
    if (!isLocal) {
      statusEl = document.createElement('div');
      statusEl.className = 'tile-status';
      statusEl.textContent = 'Conectando vídeo P2P...';
      tile.appendChild(statusEl);

      video.addEventListener('playing', () => {
        statusEl.classList.add('hidden');
      });
    }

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

    const tileRecord = { el: tile, video, statusEl, pc, statsInterval: null };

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

      const tryPlay = () => {
        if (!video.srcObject) return;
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

      video.addEventListener('loadedmetadata', tryPlay);
      if (stream) tryPlay();

      // Botão para pedir reconexão do vídeo caso o P2P trave
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'tile-btn';
      retryBtn.textContent = 'Reconectar';
      retryBtn.title = 'Solicitar reconexão da transmissão';
      retryBtn.addEventListener('click', () => {
        setTileStatus(tileKey, 'Reconectando vídeo P2P...');
        publishToPeer(tileKey, { type: 'request-offer' });
      });
      rightGroup.appendChild(retryBtn);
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

    // Botão de Estatísticas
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
          const activePc = tileRecord.pc || incomingPeers.get(tileKey)?.pc;
          if (!activePc || activePc.connectionState === 'closed') {
            statsBox.textContent = 'Sem conexão P2P';
            return;
          }
          try {
            const report = await activePc.getStats();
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

  async function applyVideoBitrate(pc) {
    const videoSender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!videoSender || !videoSender.getParameters) return;

    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = getTargetBitrate();
      await videoSender.setParameters(params);
    } catch {
      // Alguns navegadores limitam alteração dinâmica de bitrate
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
    if (localStream) return;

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

    publishBroadcast({ type: 'start-share', name: currentName });

    // Envia oferta WebRTC para todos os amigos que já estão na sala
    for (const peerId of peers.keys()) {
      if (peerId !== selfId) {
        await createOfferForViewer(peerId);
      }
    }

    showToast('Compartilhamento iniciado!', 'success');
  }

  async function switchSharedWindow() {
    if (!localStream) return;

    const newStream = await captureWindowStream();
    if (!newStream) return;

    const oldStream = localStream;
    const oldHasAudio = oldStream.getAudioTracks().length > 0;
    const newHasAudio = newStream.getAudioTracks().length > 0;

    localStream = newStream;
    const [newVideoTrack] = newStream.getVideoTracks();
    const [newAudioTrack] = newStream.getAudioTracks();

    if (newVideoTrack) {
      newVideoTrack.addEventListener('ended', () => {
        stopSharing();
      });
    }

    createOrUpdateTile('local', `${currentName} (Você)`, localStream, { isLocal: true });

    if (oldHasAudio === newHasAudio) {
      for (const { pc } of outgoingPeers.values()) {
        for (const sender of pc.getSenders()) {
          if (sender.track?.kind === 'video' && newVideoTrack) {
            await sender.replaceTrack(newVideoTrack);
          } else if (sender.track?.kind === 'audio' && newAudioTrack) {
            await sender.replaceTrack(newAudioTrack);
          }
        }
        await applyVideoBitrate(pc);
      }
    } else {
      const viewerIds = Array.from(outgoingPeers.keys());
      closeAllOutgoingPeers();
      for (const viewerId of viewerIds) {
        await createOfferForViewer(viewerId);
      }
    }

    oldStream.getTracks().forEach((track) => track.stop());
    showToast('Janela atualizada!', 'success');
  }

  function stopSharing({ notifyRoom = true } = {}) {
    if (!localStream) return;

    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;

    closeAllOutgoingPeers();
    removeTile('local');

    const selfPeer = peers.get(selfId);
    if (selfPeer) selfPeer.isSharing = false;
    renderParticipants();
    updateShareButtons();

    if (notifyRoom) {
      publishBroadcast({ type: 'stop-share' });
      showToast('Compartilhamento encerrado.');
    }
  }

  // ==================== WEBRTC: TRANSMISSOR (OUTGOING) ====================

  async function createOfferForViewer(viewerId) {
    if (!localStream || viewerId === selfId) return;

    closeOutgoingPeer(viewerId);

    const pc = new RTCPeerConnection(cachedRtcConfig);
    const entry = { pc, pendingCandidates: [] };
    outgoingPeers.set(viewerId, entry);

    for (const track of localStream.getTracks()) {
      pc.addTrack(track, localStream);
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        publishToPeer(viewerId, {
          type: 'ice',
          streamOwnerId: selfId,
          candidate: event.candidate,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closeOutgoingPeer(viewerId);
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await applyVideoBitrate(pc);

      publishToPeer(viewerId, {
        type: 'offer',
        name: currentName,
        streamOwnerId: selfId,
        sdp: pc.localDescription,
      });
    } catch (err) {
      console.error('Erro ao criar oferta WebRTC:', err);
      closeOutgoingPeer(viewerId);
    }
  }

  async function handleAnswerFromViewer(viewerId, sdp) {
    const entry = outgoingPeers.get(viewerId);
    if (!entry) return;

    try {
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      for (const candidate of entry.pendingCandidates) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
      entry.pendingCandidates = [];
    } catch (err) {
      console.error('Erro ao aplicar answer WebRTC:', err);
    }
  }

  function closeOutgoingPeer(viewerId) {
    const entry = outgoingPeers.get(viewerId);
    if (!entry) return;
    entry.pc.close();
    outgoingPeers.delete(viewerId);
  }

  function closeAllOutgoingPeers() {
    for (const viewerId of Array.from(outgoingPeers.keys())) {
      closeOutgoingPeer(viewerId);
    }
  }

  // ==================== WEBRTC: ESPECTADOR (INCOMING) ====================

  async function handleOfferFromSharer(sharerId, sharerName, sdp) {
    closeIncomingPeer(sharerId, { keepTile: true });

    const pc = new RTCPeerConnection(cachedRtcConfig);
    const remoteStream = new MediaStream();
    const entry = { pc, pendingCandidates: [], remoteStream };
    incomingPeers.set(sharerId, entry);

    const displayName = peers.get(sharerId)?.name || sharerName || 'Amigo';
    createOrUpdateTile(sharerId, displayName, remoteStream, { isLocal: false, pc });
    setTileStatus(sharerId, 'Conectando vídeo P2P...');

    pc.ontrack = (event) => {
      if (event.streams && event.streams[0]) {
        for (const track of event.streams[0].getTracks()) {
          if (!remoteStream.getTracks().includes(track)) {
            remoteStream.addTrack(track);
          }
        }
      } else if (event.track) {
        remoteStream.addTrack(event.track);
      }

      const nameNow = peers.get(sharerId)?.name || sharerName || 'Amigo';
      const tile = createOrUpdateTile(sharerId, nameNow, remoteStream, { isLocal: false, pc });
      tile.video.play().catch(() => {});
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        publishToPeer(sharerId, {
          type: 'ice',
          streamOwnerId: sharerId,
          candidate: event.candidate,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        setTileStatus(sharerId, '');
      } else if (pc.connectionState === 'disconnected') {
        setTileStatus(sharerId, 'Conexão instável, tentando recuperar...');
      } else if (pc.connectionState === 'failed') {
        setTileStatus(
          sharerId,
          'Falha na conexão direta P2P (rede/NAT restrito). Clique em "Reconectar" ou configure um servidor TURN.'
        );
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      for (const candidate of entry.pendingCandidates) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
      entry.pendingCandidates = [];

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      publishToPeer(sharerId, {
        type: 'answer',
        streamOwnerId: sharerId,
        sdp: pc.localDescription,
      });
    } catch (err) {
      console.error('Erro ao responder oferta WebRTC:', err);
      setTileStatus(sharerId, 'Erro ao negociar vídeo. Clique em "Reconectar".');
    }
  }

  async function handleIncomingIce(fromId, streamOwnerId, candidate) {
    const entry =
      streamOwnerId === selfId
        ? outgoingPeers.get(fromId)
        : incomingPeers.get(fromId);

    if (!entry) return;

    try {
      if (entry.pc.remoteDescription) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } else {
        entry.pendingCandidates.push(candidate);
      }
    } catch (err) {
      console.error('Erro ao adicionar ICE candidate:', err);
    }
  }

  function closeIncomingPeer(sharerId, { keepTile = false } = {}) {
    const entry = incomingPeers.get(sharerId);
    if (entry) {
      entry.pc.close();
      incomingPeers.delete(sharerId);
    }
    if (!keepTile) {
      removeTile(sharerId);
    }
  }

  function closeAllIncomingPeers() {
    for (const sharerId of Array.from(incomingPeers.keys())) {
      closeIncomingPeer(sharerId);
    }
  }

  // ==================== SINALIZAÇÃO VIA MQTT (WSS) ====================

  function upsertPeer(peerId, name, isSharing) {
    const existing = peers.get(peerId);
    const isNew = !existing;
    const cleanName =
      (typeof name === 'string' && name.trim().slice(0, 24)) ||
      existing?.name ||
      `Amigo-${peerId.slice(0, 4)}`;

    peers.set(peerId, {
      id: peerId,
      name: cleanName,
      isSharing: typeof isSharing === 'boolean' ? isSharing : Boolean(existing?.isSharing),
      lastSeen: Date.now(),
    });

    const tile = streamTiles.get(peerId);
    if (tile) {
      const labelEl = tile.el.querySelector('.stream-label-text');
      if (labelEl) labelEl.textContent = cleanName;
    }

    renderParticipants();
    return { isNew, name: cleanName };
  }

  async function handleSignalingMessage(msg) {
    if (!msg || !msg.from || msg.from === selfId) return;
    const fromId = msg.from;

    switch (msg.type) {
      case 'hello': {
        const { isNew, name } = upsertPeer(fromId, msg.name, msg.isSharing);
        if (isNew) {
          showToast(`${name} entrou na sala!`, 'success');
        }

        // Responde apresentando quem já está aqui
        publishToPeer(fromId, {
          type: 'welcome',
          name: currentName,
          isSharing: Boolean(localStream),
        });

        // Se já estamos compartilhando a janela, já iniciamos o vídeo para o amigo
        if (localStream) {
          await createOfferForViewer(fromId);
        }
        break;
      }

      case 'welcome': {
        const { isNew, name } = upsertPeer(fromId, msg.name, msg.isSharing);
        if (isNew) {
          showToast(`${name} está na sala!`, 'success');
        }

        // Se o amigo já está compartilhando e não chegou oferta em 1.8s, solicitamos explicitamente
        if (msg.isSharing && !incomingPeers.has(fromId)) {
          setTimeout(() => {
            const p = peers.get(fromId);
            if (p?.isSharing && !incomingPeers.has(fromId)) {
              publishToPeer(fromId, { type: 'request-offer' });
            }
          }, 1800);
        }
        break;
      }

      case 'heartbeat': {
        upsertPeer(fromId, msg.name, msg.isSharing);
        break;
      }

      case 'leave': {
        const leftPeer = peers.get(fromId);
        peers.delete(fromId);
        closeOutgoingPeer(fromId);
        closeIncomingPeer(fromId);
        renderParticipants();
        if (leftPeer) {
          showToast(`${leftPeer.name} saiu da sala.`);
        }
        break;
      }

      case 'start-share': {
        const { name } = upsertPeer(fromId, msg.name, true);
        showToast(`${name} começou a compartilhar a tela.`);
        break;
      }

      case 'stop-share': {
        const peer = peers.get(fromId);
        if (peer) {
          peer.isSharing = false;
          showToast(`${peer.name} parou de compartilhar.`);
        }
        closeIncomingPeer(fromId);
        renderParticipants();
        break;
      }

      case 'request-offer': {
        if (localStream) {
          await createOfferForViewer(fromId);
        }
        break;
      }

      case 'offer': {
        upsertPeer(fromId, msg.name, true);
        await handleOfferFromSharer(fromId, msg.name, msg.sdp);
        break;
      }

      case 'answer': {
        await handleAnswerFromViewer(fromId, msg.sdp);
        break;
      }

      case 'ice': {
        await handleIncomingIce(fromId, msg.streamOwnerId, msg.candidate);
        break;
      }

      default:
        break;
    }
  }

  function disconnectMqtt() {
    clearTimeout(brokerFallbackTimer);
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);

    if (mqttClient) {
      try {
        mqttClient.removeAllListeners();
        mqttClient.end(true);
      } catch {
        // noop
      }
      mqttClient = null;
    }
  }

  function connectToBroker(index) {
    if (typeof window.mqtt === 'undefined') {
      setConnectionStatus('disconnected', 'Erro ao carregar MQTT');
      showToast('Não foi possível carregar o módulo de conexão. Recarregue a página.', 'error');
      return;
    }

    disconnectMqtt();

    brokerIndex = index % MQTT_BROKERS.length;
    const broker = MQTT_BROKERS[brokerIndex];
    activeBrokerName = broker.name;

    setConnectionStatus('reconnecting', `Conectando (${broker.name})...`);

    const client = window.mqtt.connect(broker.url, {
      clientId: `dotshare_${selfId}_${Math.random().toString(16).slice(2, 6)}`,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 3000,
      connectTimeout: 8000,
      will: {
        topic: topicBroadcast(),
        payload: JSON.stringify({ type: 'leave', from: selfId }),
        qos: 0,
        retain: false,
      },
    });

    mqttClient = client;

    // Se o primeiro broker não conectar em 6 segundos, troca automaticamente para o próximo
    brokerFallbackTimer = setTimeout(() => {
      if (!manualLeave && mqttClient === client && !client.connected) {
        const nextIndex = (brokerIndex + 1) % MQTT_BROKERS.length;
        showToast(`${broker.name} demorou para responder. Tentando ${MQTT_BROKERS[nextIndex].name}...`);
        connectToBroker(nextIndex);
      }
    }, 6000);

    client.on('connect', () => {
      clearTimeout(brokerFallbackTimer);

      client.subscribe([topicBroadcast(), topicPeer(selfId)], { qos: 0 }, (err) => {
        if (err) {
          showToast('Erro ao entrar no canal da sala.', 'error');
          return;
        }

        renderParticipants();

        // Anuncia presença na sala
        publishBroadcast({
          type: 'hello',
          name: currentName,
          isSharing: Boolean(localStream),
        });

        // Heartbeat a cada 15s para manter presença sincronizada
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          publishBroadcast({
            type: 'heartbeat',
            name: currentName,
            isSharing: Boolean(localStream),
          });
        }, 15000);

        // Remove participantes silenciosos há mais de 45s
        clearInterval(cleanupTimer);
        cleanupTimer = setInterval(() => {
          const now = Date.now();
          let changed = false;
          for (const [peerId, peer] of peers.entries()) {
            if (peerId !== selfId && now - peer.lastSeen > 45000) {
              peers.delete(peerId);
              closeOutgoingPeer(peerId);
              closeIncomingPeer(peerId);
              changed = true;
            }
          }
          if (changed) renderParticipants();
        }, 15000);
      });
    });

    client.on('message', (_topic, payload) => {
      let msg;
      try {
        msg = JSON.parse(payload.toString());
      } catch {
        return;
      }
      handleSignalingMessage(msg);
    });

    client.on('reconnect', () => {
      if (!manualLeave) {
        setConnectionStatus('reconnecting', 'Reconectando...');
      }
    });

    client.on('offline', () => {
      if (!manualLeave) {
        setConnectionStatus('reconnecting', 'Sem sinal, reconectando...');
      }
    });

    client.on('error', (err) => {
      console.error('Erro MQTT:', err);
    });
  }

  function enterRoom(roomId, rawName) {
    leaveRoom({ silent: true });

    manualLeave = false;
    currentRoomId = roomId;
    currentName = rawName || `Amigo-${selfId.slice(0, 4)}`;

    peers.clear();
    peers.set(selfId, {
      id: selfId,
      name: currentName,
      isSharing: false,
      lastSeen: Date.now(),
    });

    roomCodeDisplay.textContent = currentRoomId;
    lobbyView.classList.add('hidden');
    roomView.classList.remove('hidden');
    window.history.replaceState(null, '', `/sala/${currentRoomId}`);

    renderParticipants();
    updateShareButtons();
    connectToBroker(0);
  }

  function leaveRoom({ silent = false } = {}) {
    manualLeave = true;

    if (!silent && mqttClient && mqttClient.connected) {
      publishBroadcast({ type: 'leave' });
    }

    stopSharing({ notifyRoom: false });
    closeAllIncomingPeers();
    closeAllOutgoingPeers();
    disconnectMqtt();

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

  saveTurnBtn.addEventListener('click', async () => {
    localStorage.setItem('dotshare_turn_url', turnUrlInput.value.trim());
    localStorage.setItem('dotshare_turn_user', turnUserInput.value.trim());
    localStorage.setItem('dotshare_turn_pass', turnPassInput.value.trim());
    localStorage.setItem('dotshare_force_relay', forceRelayCheckbox.checked ? '1' : '0');
    await refreshRtcConfig();
    showToast('Configuração TURN salva! Clique em "Reconectar" no vídeo.', 'success');
  });

  forceRelayCheckbox.addEventListener('change', async () => {
    localStorage.setItem('dotshare_force_relay', forceRelayCheckbox.checked ? '1' : '0');
    await refreshRtcConfig();
    showToast(
      forceRelayCheckbox.checked
        ? 'Modo Relay (TURN) forçado. Clique em "Reconectar" no vídeo.'
        : 'Modo automático (P2P + fallback TURN) ativado.'
    );
  });

  window.addEventListener('beforeunload', () => {
    if (mqttClient && mqttClient.connected && currentRoomId) {
      publishBroadcast({ type: 'leave' });
    }
  });

  // ==================== INICIALIZAÇÃO ====================

  const savedNick = localStorage.getItem('dotshare_nickname');
  if (savedNick) {
    nicknameInput.value = savedNick;
  }

  turnUrlInput.value = localStorage.getItem('dotshare_turn_url') || '';
  turnUserInput.value = localStorage.getItem('dotshare_turn_user') || '';
  turnPassInput.value = localStorage.getItem('dotshare_turn_pass') || '';
  forceRelayCheckbox.checked = localStorage.getItem('dotshare_force_relay') === '1';
  refreshRtcConfig();

  const urlRoom = extractRoomFromUrl();
  roomInput.value = urlRoom || generateRoomCode();

  if (window.innerWidth <= 820) {
    sidebar.classList.add('hidden');
  }
})();
