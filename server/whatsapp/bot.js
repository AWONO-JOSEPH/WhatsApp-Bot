const path = require("path");
const https = require("https");
const readline = require("readline");
const qrcode = require("qrcode-terminal");

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
} = require("@whiskeysockets/baileys");

const askAI = require("../ai/ollama");

/** Dossier d’auth toujours à la racine du projet, quel que soit le répertoire courant. */
const AUTH_DIR = path.join(__dirname, "..", "..", "auth");

/**
 * Mode code : définir WHATSAPP_PAIRING=1 (optionnel : WHATSAPP_PHONE=2376XXXXXXXX).
 * Sinon : QR dans le terminal (recommandé sous Baileys 7).
 */
function usePairingMode() {
  const v = process.env.WHATSAPP_PAIRING;
  return v === "1" || v === "true";
}

function sanitizePhone(raw) {
  return String(raw).replace(/\D/g, "");
}

let pairingHandshakeStarted = false;
let tlsCertHelpShown = false;

/** Une réponse à la fois par JID (évite des « en train d’écrire » qui se chevauchent). */
const replyChainByJid = new Map();

/** WhatsApp peut émettre le même message en « notify » puis « append » : on ignore append. */
const handledWaMessageKeys = new Map();
const HANDLED_WA_TTL_MS = 20 * 60 * 1000;

function pruneHandledWaKeys() {
  const now = Date.now();
  for (const [k, t] of handledWaMessageKeys) {
    if (now - t > HANDLED_WA_TTL_MS) handledWaMessageKeys.delete(k);
  }
}

/**
 * @returns {boolean} true si on doit traiter ce message, false si déjà traité
 */
function claimWaMessageForReply(remoteJid, msgId) {
  pruneHandledWaKeys();
  if (!msgId) return true;
  const key = `${remoteJid}|${msgId}`;
  if (handledWaMessageKeys.has(key)) return false;
  handledWaMessageKeys.set(key, Date.now());
  return true;
}

/** Même texte long renvoyé plusieurs fois avec des id différents (rare mais possible). */
const recentUserBodyKeys = new Map();
const USER_BODY_DEDUP_MS = 2 * 60 * 1000;
const USER_BODY_MIN_LEN = 36;

function pruneUserBodyKeys() {
  const now = Date.now();
  for (const [k, t] of recentUserBodyKeys) {
    if (now - t > USER_BODY_DEDUP_MS) recentUserBodyKeys.delete(k);
  }
}

function claimUserBodyOnce(remoteJid, text) {
  const body = String(text).trim();
  if (body.length < USER_BODY_MIN_LEN) return true;
  pruneUserBodyKeys();
  const norm = body.toLowerCase().replace(/\s+/g, " ");
  const key = `${remoteJid}|${norm}`;
  if (recentUserBodyKeys.has(key)) return false;
  recentUserBodyKeys.set(key, Date.now());
  return true;
}

function runSerialized(jid, task) {
  const prev = replyChainByJid.get(jid) || Promise.resolve();
  const next = prev
    .then(() => task())
    .catch((err) => {
      console.error("[WhatsApp] Erreur traitement message :", err.message || err);
    });
  replyChainByJid.set(jid, next);
  return next;
}

function isTlsCertificateError(message) {
  const m = String(message || "").toLowerCase();
  return (
    m.includes("unable to verify the first certificate") ||
    m.includes("self_signed_cert") ||
    m.includes("unable to get local issuer certificate") ||
    m.includes("cert has expired")
  );
}

function warnTlsCertificateOnce(msg) {
  if (tlsCertHelpShown || !isTlsCertificateError(msg)) return;
  tlsCertHelpShown = true;
  console.error(`
[WhatsApp] Erreur de certificat TLS (connexion WebSocket vers WhatsApp).
Cela arrive souvent avec un antivirus / proxy d’entreprise qui inspecte le HTTPS.

Solutions (dans l’ordre recommandé) :
  1) Lancer avec les certificats Windows :  npm start
     (équivalent : node --use-system-ca server/index.js)
  2) Exporter la CA racine du proxy au format PEM, puis :
     set NODE_EXTRA_CA_CERTS=C:\\chemin\\vers\\corp-ca.pem
  3) Dernier recours (moins sûr) :  set WHATSAPP_TLS_INSECURE=1
`);
}

function makeHttpsAgentForSocket() {
  const insecure =
    process.env.WHATSAPP_TLS_INSECURE === "1" ||
    process.env.WHATSAPP_TLS_INSECURE === "true";
  if (!insecure) return undefined;
  console.warn(
    "[WhatsApp] WHATSAPP_TLS_INSECURE=1 : la vérification TLS du WebSocket est désactivée."
  );
  return new https.Agent({ rejectUnauthorized: false });
}

async function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const WHATSAPP_FALLBACK_REPLY =
  "Désolée, un souci technique m’a empêché de finir la réponse. Pouvez-vous reformuler votre message ?";

async function sendPresencePausedSafe(sock, toJid) {
  try {
    await sock.sendPresenceUpdate("paused", toJid);
  } catch (_) {}
}

/**
 * Affiche « en train d’écrire » pendant la génération, puis envoie le texte.
 * Garantit l’arrêt de la présence et un message utilisateur en cas d’échec.
 */
async function sendReplyWithTyping(sock, toJid, getReplyText) {
  const started = Date.now();
  await sock.presenceSubscribe(toJid).catch(() => {});

  let composingActive = false;
  try {
    await sock.sendPresenceUpdate("composing", toJid);
    composingActive = true;

    const reply = await getReplyText();
    const text = typeof reply === "string" ? reply.trim() : "";
    const finalText = text.length ? text : WHATSAPP_FALLBACK_REPLY;

    const extraDelayMs = Math.min(
      500,
      Math.max(0, Math.floor(finalText.length * 3))
    );
    await delay(extraDelayMs);

    try {
      await sock.sendMessage(toJid, { text: finalText });
    } catch (sendErr) {
      console.error(
        "[WhatsApp] sendMessage échoué :",
        sendErr.message || sendErr,
        { toJid, ms: Date.now() - started }
      );
      try {
        await sock.sendMessage(toJid, { text: WHATSAPP_FALLBACK_REPLY });
      } catch (fallbackErr) {
        console.error(
          "[WhatsApp] envoi du message de secours échoué :",
          fallbackErr.message || fallbackErr
        );
      }
    }
  } catch (err) {
    console.error(
      "[WhatsApp] sendReplyWithTyping :",
      err.message || err,
      { toJid, ms: Date.now() - started }
    );
    try {
      await sock.sendMessage(toJid, { text: WHATSAPP_FALLBACK_REPLY });
    } catch (fallbackErr) {
      console.error(
        "[WhatsApp] envoi du message de secours échoué :",
        fallbackErr.message || fallbackErr
      );
    }
  } finally {
    if (composingActive) {
      await sendPresencePausedSafe(sock, toJid);
    }
  }
}

async function requestPairingOnce(sock) {
  let phone = "";
  const envPhone = process.env.WHATSAPP_PHONE;
  if (envPhone) {
    phone = sanitizePhone(envPhone);
  } else {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    phone = await new Promise((resolve) => {
      rl.question(
        "Numéro WhatsApp (chiffres uniquement + indicatif pays, ex: 2376XXXXXXXX) : ",
        (answer) => {
          rl.close();
          resolve(sanitizePhone(answer));
        }
      );
    });
  }

  if (!phone || phone.length < 10) {
    console.error(
      "Numéro invalide. Pas de + ni d’espaces — uniquement chiffres avec indicatif pays."
    );
    return;
  }

  await delay(Number(process.env.WHATSAPP_PAIRING_DELAY_MS) || 1500);

  try {
    const code = await sock.requestPairingCode(phone);
    console.log(
      "\n>>> Code d’appariement :",
      code,
      "\n>>> Sur le téléphone : WhatsApp > Paramètres > Appareils liés > Lier un appareil > Appariement avec numéro de téléphone.\n"
    );
  } catch (err) {
    console.error("Échec requestPairingCode :", err.message || err);
  }
}

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const pairing = usePairingMode();
  const tlsAgent = makeHttpsAgentForSocket();

  const sock = makeWASocket({
    auth: state,
    browser: Browsers.windows("Global Skills Bot"),
    ...(tlsAgent ? { agent: tlsAgent } : {}),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !pairing) {
      console.log(
        "\n--- Scannez ce QR avec WhatsApp : Paramètres > Appareils liés > Lier un appareil ---\n"
      );
      qrcode.generate(qr, { small: true });
    }

    if (
      connection === "connecting" &&
      pairing &&
      !sock.authState.creds.registered &&
      !pairingHandshakeStarted
    ) {
      pairingHandshakeStarted = true;
      await requestPairingOnce(sock);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const msg = lastDisconnect?.error?.message || "";

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(
        `[WhatsApp] Connexion fermée — ${msg} (code ${statusCode}). Reconnexion : ${shouldReconnect}`
      );

      warnTlsCertificateOnce(msg);

      if (
        statusCode === DisconnectReason.badSession &&
        !isTlsCertificateError(msg)
      ) {
        console.log(
          "Astuce : session locale corrompue — fermez le bot, supprimez le dossier « auth », puis relancez pour refaire un appariage."
        );
      }

      if (shouldReconnect) {
        pairingHandshakeStarted = false;
        setTimeout(() => connectToWhatsApp(), 3500);
      }
    } else if (connection === "open") {
      console.log("[WhatsApp] Connecté.");
    }
  });

  sock.ev.on("messages.upsert", async (event) => {
    const { messages, type } = event;
    if (type === "append") return;

    for (const msg of messages) {
      if (!msg.message) continue;
      if (msg.key.fromMe) continue;

      const messageText =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text;

      if (!messageText) continue;

      const sender = msg.key.remoteJid;
      const msgId = msg.key.id;

      if (!sender || sender.includes("@broadcast")) continue;

      if (!claimWaMessageForReply(sender, msgId)) continue;
      if (!claimUserBodyOnce(sender, messageText)) continue;

      console.log("Message:", messageText);

      void runSerialized(sender, () =>
        sendReplyWithTyping(sock, sender, () =>
          askAI(sender, messageText)
        )
      );
    }
  });
}

async function startBot() {
  try {
    if (!usePairingMode()) {
      console.log(
        "[WhatsApp] Mode QR : un QR s’affichera ci-dessous. Pour utiliser un code à 8 chiffres à la place, relancez avec WHATSAPP_PAIRING=1.\n"
      );
    }
    await connectToWhatsApp();
  } catch (err) {
    console.error("Impossible de démarrer la session WhatsApp :", err.message || err);
  }
}

module.exports = startBot;
