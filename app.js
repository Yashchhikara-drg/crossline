(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    status: $("status"), hint: $("hint"), online: $("online"), toast: $("toast"),
    start: $("start"), next: $("next"), mute: $("mute"), stop: $("stop"), report: $("report"),
    age: $("age"), audio: $("remoteAudio"),
    interests: $("interests"), lang: $("lang"), langOnly: $("langOnly"), who: $("who"), gbtn: $("gbtn"),
    remoteRing: $("remoteRing"), localRing: $("localRing"),
  };

  const TEXT = {
    idle: ["Talk to someone new", "Press start and you'll be paired with a random person for a voice-only call."],
    searching: ["Finding someone…", "Keep this tab open. You'll be connected as soon as another person joins."],
    connecting: ["Connecting…", "Setting up the call."],
    connected: ["You're live", "Say hello. Press Next person any time to move on."],
  };

  let socket, pc, localStream, audioCtx, localAn, remoteAn;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let pendingCandidates = [];
  let wantChat = false;
  let toastTimer;

  fetch("/ice").then((r) => r.json()).then((d) => { iceServers = d.iceServers; }).catch(() => {});

  // ---------- Google sign-in (optional unless the server requires it) ----------
  let config = { googleClientId: "", requireLogin: false };
  let credential = sessionStorage.getItem("cl_cred") || "";
  let sharedHint = "";

  function claims() {
    try {
      const b64 = credential.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const json = decodeURIComponent(atob(b64).split("").map((ch) => "%" + ch.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
      const c = JSON.parse(json);
      return c.exp * 1000 > Date.now() ? c : null;
    } catch { return null; }
  }

  function showWho() {
    const c = claims();
    if (!c) credential = "";
    el.who.textContent = c ? "Signed in as " + (c.name || c.email) : (config.requireLogin ? "Sign in with Google to start talking." : "");
    el.gbtn.style.display = c ? "none" : "";
  }

  function onCredential(resp) {
    credential = resp.credential;
    sessionStorage.setItem("cl_cred", credential);
    if (socket) { socket.disconnect(); socket = null; }
    showWho();
  }

  fetch("/config").then((r) => r.json()).then((c) => {
    config = c;
    showWho();
    if (!c.googleClientId) return;
    const t = setInterval(() => {
      if (!window.google || !google.accounts) return;
      clearInterval(t);
      google.accounts.id.initialize({ client_id: c.googleClientId, callback: onCredential });
      google.accounts.id.renderButton(el.gbtn, { theme: "outline", size: "large", text: "signin_with" });
    }, 200);
  }).catch(() => {});

  // ---------- interests and language ----------
  function loadPrefs() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("cl_prefs")); } catch {}
    const guess = (navigator.language || "en").slice(0, 2);
    const known = [...el.lang.options].some((o) => o.value === guess);
    el.lang.value = (saved && saved.lang) || (known ? guess : "en");
    if (saved) { el.interests.value = saved.raw || ""; el.langOnly.checked = saved.langOnly !== false; }
  }

  function prefs() {
    const p = {
      interests: el.interests.value.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 5),
      lang: el.lang.value,
      langOnly: el.langOnly.checked,
    };
    try { localStorage.setItem("cl_prefs", JSON.stringify({ raw: el.interests.value, lang: p.lang, langOnly: p.langOnly })); } catch {}
    return p;
  }

  function setState(state, hint) {
    document.body.dataset.state = state;
    el.status.textContent = TEXT[state][0];
    el.hint.textContent = hint || TEXT[state][1];
    el.next.disabled = state === "searching";
    el.mute.disabled = state === "searching";
    el.report.disabled = state !== "connected";
  }

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove("show"), 4000);
  }

  // ---------- microphone and level meters ----------
  async function ensureMic() {
    if (localStream) return;
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    localAn = analyser(audioCtx.createMediaStreamSource(localStream));
    el.mute.setAttribute("aria-pressed", "false");
    el.mute.textContent = "Mute";
  }

  function releaseMic() {
    if (localStream) localStream.getTracks().forEach((t) => t.stop());
    localStream = null; localAn = null;
  }

  function analyser(source) {
    const an = audioCtx.createAnalyser();
    an.fftSize = 256;
    source.connect(an); // not connected to speakers, so no echo
    an.buf = new Uint8Array(an.fftSize);
    an.level = 0;
    return an;
  }

  function measure(an) {
    if (!an) return 0;
    an.getByteTimeDomainData(an.buf);
    let sum = 0;
    for (const v of an.buf) { const d = (v - 128) / 128; sum += d * d; }
    const target = Math.min(1, Math.sqrt(sum / an.buf.length) * 5);
    an.level += (target - an.level) * 0.3;
    return an.level;
  }

  (function loop() {
    el.localRing.style.setProperty("--local", measure(localAn).toFixed(3));
    el.remoteRing.style.setProperty("--remote", measure(remoteAn).toFixed(3));
    requestAnimationFrame(loop);
  })();

  // ---------- WebRTC ----------
  function closePeer() {
    if (pc) { pc.onicecandidate = pc.ontrack = pc.onconnectionstatechange = null; pc.close(); }
    pc = null; remoteAn = null; pendingCandidates = [];
    el.audio.srcObject = null;
  }

  function createPeer() {
    closePeer();
    const peer = (pc = new RTCPeerConnection({ iceServers }));
    localStream.getAudioTracks().forEach((t) => peer.addTrack(t, localStream));

    peer.onicecandidate = (e) => { if (e.candidate && peer === pc) socket.emit("signal", { candidate: e.candidate }); };
    peer.ontrack = (e) => {
      if (peer !== pc) return;
      const stream = e.streams[0] || new MediaStream([e.track]);
      el.audio.srcObject = stream;
      el.audio.play().catch(() => {});
      remoteAn = analyser(audioCtx.createMediaStreamSource(stream));
    };
    peer.onconnectionstatechange = () => {
      if (peer !== pc) return;
      if (peer.connectionState === "connected") setState("connected", sharedHint || undefined);
      if (peer.connectionState === "failed") { toast("The connection failed. Finding someone else…"); findNext(); }
    };
    return peer;
  }

  function findNext() {
    closePeer();
    sharedHint = "";
    setState("searching");
    socket.emit("find", prefs());
  }

  // ---------- socket ----------
  function ensureSocket() {
    if (socket) return;
    socket = io({ auth: { credential } });

    socket.on("connect", () => { if (wantChat) findNext(); });
    socket.on("online", (n) => { el.online.textContent = n + (n === 1 ? " person online" : " people online"); });
    socket.on("waiting", () => setState("searching"));

    socket.on("matched", async ({ initiator, shared }) => {
      setState("connecting");
      const peer = createPeer();
      sharedHint = shared && shared.length ? "You both like: " + shared.join(", ") + "." : "";
      if (initiator) {
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        socket.emit("signal", { description: peer.localDescription });
      }
    });

    socket.on("signal", async (msg) => {
      if (!pc || !msg) return;
      try {
        if (msg.description) {
          await pc.setRemoteDescription(msg.description);
          for (const c of pendingCandidates.splice(0)) await pc.addIceCandidate(c);
          if (msg.description.type === "offer") {
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            socket.emit("signal", { description: pc.localDescription });
          }
        } else if (msg.candidate) {
          if (pc.remoteDescription) await pc.addIceCandidate(msg.candidate);
          else pendingCandidates.push(msg.candidate);
        }
      } catch (err) { console.warn("signal error", err); }
    });

    socket.on("partner-left", () => {
      toast("They left. Finding someone new…");
      findNext();
    });
    socket.on("rate-limited", () => toast("You're skipping too fast. Wait a moment."));
    socket.on("connect_error", (err) => {
      if (err.message === "auth-required" || err.message === "auth-invalid") {
        wantChat = false; credential = ""; sessionStorage.removeItem("cl_cred");
        socket.disconnect(); socket = null; closePeer(); releaseMic();
        setState("idle", "Please sign in with Google to continue.");
        return showWho();
      }
      if (err.message === "banned") {
        wantChat = false; closePeer(); releaseMic();
        setState("idle", "This device has been blocked after repeated reports.");
        el.start.disabled = true;
      }
    });
    socket.on("disconnect", () => {
      if (wantChat) { closePeer(); setState("searching", "Lost connection to the server. Reconnecting…"); }
    });
  }

  // ---------- controls ----------
  el.start.addEventListener("click", async () => {
    if (!el.age.checked) return toast("Please confirm you're 18 or older to continue.");
    if (config.requireLogin && !claims()) return toast("Please sign in with Google first.");
    try { await ensureMic(); }
    catch { return toast("Microphone access is blocked. Allow it in your browser's site settings."); }
    wantChat = true;
    ensureSocket();
    if (socket.connected) findNext();
    setState("searching");
  });

  el.next.addEventListener("click", () => { if (socket) findNext(); });

  el.mute.addEventListener("click", () => {
    if (!localStream) return;
    const track = localStream.getAudioTracks()[0];
    track.enabled = !track.enabled;
    el.mute.setAttribute("aria-pressed", String(!track.enabled));
    el.mute.textContent = track.enabled ? "Mute" : "Unmute";
  });

  el.report.addEventListener("click", () => {
    socket.emit("report", "user-report");
    toast("Reported. Finding someone new…");
    findNext();
  });

  el.stop.addEventListener("click", () => {
    wantChat = false;
    if (socket) socket.emit("stop");
    closePeer(); releaseMic();
    setState("idle");
  });

  loadPrefs();
  setState("idle");
})();
