const authView = document.getElementById("authView");
const appView = document.getElementById("appView");
const authForm = document.getElementById("authForm");
const authError = document.getElementById("authError");
const usernameInput = document.getElementById("usernameInput");
const passwordInput = document.getElementById("passwordInput");
const authSubmit = document.getElementById("authSubmit");
const loginTab = document.getElementById("loginTab");
const registerTab = document.getElementById("registerTab");
const searchInput = document.getElementById("searchInput");
const userList = document.getElementById("userList");
const messagesBox = document.getElementById("messages");
const messageForm = document.getElementById("messageForm");
const messageInput = document.getElementById("messageInput");
const emptyChat = document.getElementById("emptyChat");
const activeChat = document.getElementById("activeChat");
const toast = document.getElementById("toast");
const callButton = document.getElementById("callButton");
const callOverlay = document.getElementById("callOverlay");
const callTitle = document.getElementById("callTitle");
const callStatus = document.getElementById("callStatus");
const incomingActions = document.getElementById("incomingActions");
const activeActions = document.getElementById("activeActions");
const remoteAudio = document.getElementById("remoteAudio");
const acceptCallButton = document.getElementById("acceptCallButton");
const rejectCallButton = document.getElementById("rejectCallButton");
const muteCallButton = document.getElementById("muteCallButton");
const endCallButton = document.getElementById("endCallButton");
const notifyButton = document.getElementById("notifyButton");
const unreadBadge = document.getElementById("unreadBadge");

let mode = "login";
let token = localStorage.getItem("nextalk_token");
let currentUser = null;
let selectedUser = null;
let socket = null;
let searchTimer = null;
const knownUsers = new Map();
const unreadCounts = new Map();
let notificationsEnabled = localStorage.getItem("nextalk_notifications") === "on";

function totalUnread() {
  let total = 0;
  for (const count of unreadCounts.values()) total += count;
  return total;
}

function updateUnreadUI() {
  const total = totalUnread();
  unreadBadge.textContent = total > 99 ? "99+" : String(total);
  unreadBadge.classList.toggle("hidden", total === 0);
  document.title = total ? `(${total}) NexTalk` : "NexTalk — мессенджер";
  userList.querySelectorAll(".user-item").forEach((item) => {
    const id = Number(item.dataset.userId);
    let badge = item.querySelector(".user-unread");
    const count = unreadCounts.get(id) || 0;
    if (count && !badge) {
      badge = document.createElement("span");
      badge.className = "user-unread";
      item.append(badge);
    }
    if (badge) {
      badge.textContent = count > 99 ? "99+" : String(count);
      badge.classList.toggle("hidden", count === 0);
    }
  });
}

function playMessageSound() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    const context = new AudioContextClass();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 740;
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.045, context.currentTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.16);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.17);
    oscillator.onended = () => context.close();
  } catch (_) {}
}

notifyButton.addEventListener("click", async () => {
  if (!("Notification" in window)) {
    showToast("Этот браузер не поддерживает уведомления.");
    return;
  }
  if (Notification.permission === "denied") {
    showToast("Разреши уведомления для NexTalk в настройках браузера.");
    return;
  }
  if (Notification.permission === "default") {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      showToast("Разрешение на уведомления не получено.");
      return;
    }
  }
  notificationsEnabled = !notificationsEnabled;
  localStorage.setItem("nextalk_notifications", notificationsEnabled ? "on" : "off");
  notifyButton.classList.toggle("enabled", notificationsEnabled);
  notifyButton.title = notificationsEnabled ? "Отключить уведомления" : "Включить уведомления";
  showToast(notificationsEnabled ? "Уведомления включены." : "Уведомления отключены.");
});

function notifyIncomingMessage(message) {
  unreadCounts.set(message.senderId, (unreadCounts.get(message.senderId) || 0) + 1);
  updateUnreadUI();
  playMessageSound();
  if (notificationsEnabled && ("Notification" in window) && Notification.permission === "granted" && document.hidden) {
    const notification = new Notification(`Сообщение от @${message.senderUsername}`, {
      body: message.body.slice(0, 140),
      tag: `nextalk-user-${message.senderId}`
    });
    notification.onclick = () => {
      window.focus();
      const user = knownUsers.get(message.senderId);
      if (user) openChat(user);
      notification.close();
    };
  }
}
let currentCall = null;
let peerConnection = null;
let localAudioStream = null;
let pendingIceCandidates = [];
let rtcConfigPromise = null;

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2400);
}

async function api(url, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Ошибка запроса");
  return data;
}

function setMode(nextMode) {
  mode = nextMode;
  loginTab.classList.toggle("active", mode === "login");
  registerTab.classList.toggle("active", mode === "register");
  authSubmit.textContent = mode === "login" ? "Войти" : "Создать аккаунт";
  passwordInput.autocomplete = mode === "login" ? "current-password" : "new-password";
  authError.textContent = "";
}

loginTab.addEventListener("click", () => setMode("login"));
registerTab.addEventListener("click", () => setMode("register"));

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  authError.textContent = "";
  authSubmit.disabled = true;
  try {
    const endpoint = mode === "login" ? "/api/login" : "/api/register";
    const data = await api(endpoint, {
      method: "POST",
      body: JSON.stringify({
        username: usernameInput.value,
        password: passwordInput.value
      })
    });
    token = data.token;
    localStorage.setItem("nextalk_token", token);
    await enterApp(data.user);
  } catch (error) {
    authError.textContent = error.message;
  } finally {
    authSubmit.disabled = false;
  }
});

async function enterApp(user) {
  currentUser = user;
  notifyButton.classList.toggle("enabled", notificationsEnabled && ("Notification" in window) && Notification.permission === "granted");
  notifyButton.title = notificationsEnabled ? "Отключить уведомления" : "Включить уведомления";
  authView.classList.add("hidden");
  appView.classList.remove("hidden");
  document.getElementById("myUsername").textContent = user.username;
  document.getElementById("myAvatar").textContent = user.username[0].toUpperCase();
  connectSocket();
  searchInput.value = "";
  userList.innerHTML = '<div class="empty-note">Введи username для поиска</div>';
}

function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });

  socket.on("connect_error", (error) => {
    showToast(error.message === "Не авторизован" ? "Сессия истекла. Войди снова." : "Нет соединения с сервером.");
    if (error.message === "Не авторизован") logout();
  });

  socket.on("new_message", (message) => {
    if (!selectedUser) {
      if (message.senderId !== currentUser.id) {
        knownUsers.set(message.senderId, { id: message.senderId, username: message.senderUsername });
        notifyIncomingMessage(message);
      }
      return;
    }
    const belongsToOpenChat =
      (message.senderId === currentUser.id && message.recipientId === selectedUser.id) ||
      (message.senderId === selectedUser.id && message.recipientId === currentUser.id);
    if (belongsToOpenChat) {
      if (!messagesBox.querySelector(`[data-message-id="${message.id}"]`)) {
        renderMessage(message);
      }
    } else if (message.senderId !== currentUser.id) {
      knownUsers.set(message.senderId, { id: message.senderId, username: message.senderUsername });
      notifyIncomingMessage(message);
      showToast(`Новое сообщение от @${message.senderUsername}`);
    }
  });

  socket.on("presence", ({ userId, online }) => {
    const item = userList.querySelector(`[data-user-id="${userId}"] .user-meta small`);
    if (item) item.textContent = online ? "В сети" : "Не в сети";
    if (selectedUser && selectedUser.id === userId) {
      document.getElementById("chatPresence").textContent = online ? "В сети" : "Не в сети";
    }
  });

  socket.on("call:incoming", ({ callId, caller }) => {
    if (currentCall) {
      socket.emit("call:reject", { callId });
      return;
    }
    currentCall = { callId, peerId: caller.id, peerUsername: caller.username, role: "callee", status: "ringing" };
    showCall("@" + caller.username, "Входящий звонок…", "incoming");
    playCallTone();
  });

  socket.on("call:accepted", async ({ callId }) => {
    if (!currentCall || currentCall.callId !== callId || currentCall.role !== "caller") return;
    stopCallTone();
    try {
      await preparePeerConnection();
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      socket.emit("call:offer", { callId, data: offer });
      currentCall.status = "active";
      showCall("@" + currentCall.peerUsername, "Соединяем…", "active");
    } catch (error) {
      showToast(error.message || "Не удалось начать звонок.");
      endCurrentCall(true);
    }
  });

  socket.on("call:offer", async ({ callId, data }) => {
    if (!currentCall || currentCall.callId !== callId || currentCall.role !== "callee") return;
    try {
      await preparePeerConnection();
      await peerConnection.setRemoteDescription(new RTCSessionDescription(data));
      await flushIceCandidates();
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      socket.emit("call:answer", { callId, data: answer });
      callStatus.textContent = "Разговор · 00:00";
      startCallClock();
    } catch (error) {
      showToast(error.message || "Не удалось принять звонок.");
      endCurrentCall(true);
    }
  });

  socket.on("call:answer", async ({ callId, data }) => {
    if (!currentCall || currentCall.callId !== callId || !peerConnection) return;
    try {
      await peerConnection.setRemoteDescription(new RTCSessionDescription(data));
      await flushIceCandidates();
      callStatus.textContent = "Разговор · 00:00";
      startCallClock();
    } catch (error) {
      showToast("Не удалось установить соединение.");
      endCurrentCall(true);
    }
  });

  socket.on("call:ice", async ({ callId, data }) => {
    if (!currentCall || currentCall.callId !== callId || !peerConnection) return;
    try {
      const candidate = new RTCIceCandidate(data);
      if (peerConnection.remoteDescription) await peerConnection.addIceCandidate(candidate);
      else pendingIceCandidates.push(candidate);
    } catch (error) { console.warn("ICE candidate error", error); }
  });

  socket.on("call:ended", ({ callId, reason }) => {
    if (!currentCall || currentCall.callId !== callId) return;
    const message = reason === "rejected" ? "Звонок отклонён" :
      reason === "cancelled" ? "Звонок отменён" :
      reason === "disconnected" ? "Собеседник отключился" : "Звонок завершён";
    cleanupCall();
    showToast(message);
  });
}

function showCall(name, status, mode) {
  callOverlay.classList.remove("hidden");
  callTitle.textContent = name;
  callStatus.textContent = status;
  incomingActions.classList.toggle("hidden", mode !== "incoming");
  activeActions.classList.toggle("hidden", mode !== "active");
  callButton.disabled = true;
}

let callToneTimer = null;
let callAudioContext = null;
function playCallTone() {
  stopCallTone();
  const beep = () => {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      callAudioContext = callAudioContext || new AudioContextClass();
      const oscillator = callAudioContext.createOscillator();
      const gain = callAudioContext.createGain();
      oscillator.frequency.value = 660;
      gain.gain.value = 0.045;
      oscillator.connect(gain); gain.connect(callAudioContext.destination);
      oscillator.start(); oscillator.stop(callAudioContext.currentTime + 0.22);
    } catch (_) {}
  };
  beep(); callToneTimer = setInterval(beep, 1400);
}
function stopCallTone() {
  if (callToneTimer) clearInterval(callToneTimer);
  callToneTimer = null;
}

async function getRtcConfig() {
  if (!rtcConfigPromise) rtcConfigPromise = fetch("/api/rtc-config").then((r) => r.json());
  return rtcConfigPromise;
}

async function preparePeerConnection() {
  if (peerConnection) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Для звонков нужен HTTPS и разрешение на микрофон.");
  }
  const config = await getRtcConfig();
  localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  peerConnection = new RTCPeerConnection(config);
  localAudioStream.getTracks().forEach((track) => peerConnection.addTrack(track, localAudioStream));
  peerConnection.ontrack = (event) => {
    remoteAudio.srcObject = event.streams[0];
    remoteAudio.play().catch(() => showToast("Нажми на страницу, чтобы разрешить звук."));
  };
  peerConnection.onicecandidate = (event) => {
    if (event.candidate && currentCall && socket) {
      socket.emit("call:ice", { callId: currentCall.callId, data: event.candidate });
    }
  };
  peerConnection.onconnectionstatechange = () => {
    if (!currentCall || !peerConnection) return;
    if (peerConnection.connectionState === "connected") {
      callStatus.textContent = "Разговор · 00:00";
      startCallClock();
    } else if (["failed", "disconnected"].includes(peerConnection.connectionState)) {
      callStatus.textContent = "Проблема с соединением…";
    }
  };
}

async function flushIceCandidates() {
  if (!peerConnection?.remoteDescription) return;
  const queued = pendingIceCandidates.splice(0);
  for (const candidate of queued) await peerConnection.addIceCandidate(candidate);
}

let callClockTimer = null;
let callStartedAt = 0;
function startCallClock() {
  if (callClockTimer) return;
  callStartedAt = Date.now();
  callClockTimer = setInterval(() => {
    if (!currentCall) return;
    const seconds = Math.floor((Date.now() - callStartedAt) / 1000);
    const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
    const ss = String(seconds % 60).padStart(2, "0");
    callStatus.textContent = `Разговор · ${mm}:${ss}`;
  }, 1000);
}

function cleanupCall() {
  stopCallTone();
  if (callClockTimer) clearInterval(callClockTimer);
  callClockTimer = null;
  if (peerConnection) peerConnection.close();
  peerConnection = null;
  if (localAudioStream) localAudioStream.getTracks().forEach((track) => track.stop());
  localAudioStream = null;
  remoteAudio.srcObject = null;
  pendingIceCandidates = [];
  currentCall = null;
  callOverlay.classList.add("hidden");
  incomingActions.classList.add("hidden");
  activeActions.classList.add("hidden");
  callButton.disabled = !selectedUser;
  muteCallButton.textContent = "Выключить микрофон";
}

function endCurrentCall(notifyServer) {
  if (!currentCall) return;
  const call = currentCall;
  if (notifyServer && socket) socket.emit(call.role === "caller" && call.status === "ringing" ? "call:cancel" : "call:end", { callId: call.callId });
  cleanupCall();
}

callButton.addEventListener("click", () => {
  if (!selectedUser || !socket || currentCall) return;
  callButton.disabled = true;
  socket.emit("call:invite", { recipientId: selectedUser.id }, (result) => {
    if (result?.error) { callButton.disabled = false; showToast(result.error); return; }
    currentCall = { callId: result.callId, peerId: selectedUser.id, peerUsername: selectedUser.username, role: "caller", status: "ringing" };
    showCall("@" + selectedUser.username, "Вызов…", "active");
    playCallTone();
  });
});

acceptCallButton.addEventListener("click", async () => {
  if (!currentCall || currentCall.role !== "callee") return;
  stopCallTone();
  try {
    await preparePeerConnection();
    currentCall.status = "active";
    showCall("@" + currentCall.peerUsername, "Подключаемся…", "active");
    socket.emit("call:accept", { callId: currentCall.callId });
  } catch (error) {
    showToast(error.message || "Не удалось получить доступ к микрофону.");
    endCurrentCall(true);
  }
});
rejectCallButton.addEventListener("click", () => {
  if (currentCall) socket.emit("call:reject", { callId: currentCall.callId });
  cleanupCall();
});
endCallButton.addEventListener("click", () => endCurrentCall(true));
muteCallButton.addEventListener("click", () => {
  if (!localAudioStream) return;
  const track = localAudioStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  muteCallButton.textContent = track.enabled ? "Выключить микрофон" : "Включить микрофон";
});

searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const query = searchInput.value.trim();
  if (!query) {
    userList.innerHTML = '<div class="empty-note">Введи username для поиска</div>';
    return;
  }
  searchTimer = setTimeout(() => searchUsers(query), 250);
});

async function searchUsers(query) {
  try {
    const data = await api(`/api/users?q=${encodeURIComponent(query)}`);
    userList.innerHTML = "";
    if (!data.users.length) {
      userList.innerHTML = '<div class="empty-note">Пользователи не найдены.</div>';
      return;
    }
    data.users.forEach((user) => {
      knownUsers.set(user.id, user);
      const item = document.createElement("div");
      item.className = "user-item" + (selectedUser?.id === user.id ? " selected" : "");
      item.dataset.userId = user.id;
      const avatar = document.createElement("div");
      avatar.className = "avatar";
      avatar.textContent = user.username[0].toUpperCase();
      const meta = document.createElement("div");
      meta.className = "user-meta";
      const name = document.createElement("strong");
      name.textContent = "@" + user.username;
      const status = document.createElement("small");
      status.textContent = "Нажми, чтобы написать";
      meta.append(name, status);
      item.append(avatar, meta);
      item.addEventListener("click", () => openChat(user));
      const unread = unreadCounts.get(user.id) || 0;
      if (unread) {
        const badge = document.createElement("span");
        badge.className = "user-unread";
        badge.textContent = unread > 99 ? "99+" : String(unread);
        item.append(badge);
      }
      userList.append(item);
    });
  } catch (error) {
    showToast(error.message);
  }
}

async function openChat(user) {
  selectedUser = user;
  unreadCounts.delete(user.id);
  updateUnreadUI();
  emptyChat.classList.add("hidden");
  activeChat.classList.remove("hidden");
  document.getElementById("chatUsername").textContent = "@" + user.username;
  document.getElementById("chatAvatar").textContent = user.username[0].toUpperCase();
  document.getElementById("chatPresence").textContent = "Личный чат";
  callButton.disabled = false;
  userList.querySelectorAll(".user-item").forEach((item) => {
    item.classList.toggle("selected", Number(item.dataset.userId) === user.id);
  });
  messagesBox.innerHTML = "";
  try {
    const data = await api(`/api/messages/${user.id}`);
    data.messages.forEach(renderMessage);
    messagesBox.scrollTop = messagesBox.scrollHeight;
    messageInput.focus();
  } catch (error) {
    showToast(error.message);
  }
}

function renderMessage(message) {
  const node = document.createElement("div");
  node.className = "message" + (message.senderId === currentUser.id ? " mine" : "");
  node.dataset.messageId = message.id;
  const body = document.createElement("div");
  body.textContent = message.body;
  const time = document.createElement("span");
  time.className = "message-time";
  const date = new Date(message.createdAt);
  time.textContent = Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  node.append(body, time);
  messagesBox.append(node);
}

messageForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const body = messageInput.value.trim();
  if (!body || !selectedUser || !socket) return;
  socket.emit("private_message", {
    recipientId: selectedUser.id,
    body
  }, (result) => {
    if (result?.error) {
      showToast(result.error);
      return;
    }
    messageInput.value = "";
    messagesBox.scrollTop = messagesBox.scrollHeight;
  });
});

document.getElementById("logoutButton").addEventListener("click", logout);

function logout() {
  if (socket) socket.disconnect();
  socket = null;
  token = null;
  currentUser = null;
  if (currentCall) endCurrentCall(true);
  selectedUser = null;
  unreadCounts.clear();
  updateUnreadUI();
  callButton.disabled = true;
  localStorage.removeItem("nextalk_token");
  appView.classList.add("hidden");
  authView.classList.remove("hidden");
  passwordInput.value = "";
}

(async function boot() {
  if (!token) return;
  try {
    const data = await api("/api/me");
    await enterApp(data.user);
  } catch {
    localStorage.removeItem("nextalk_token");
    token = null;
  }
})();
