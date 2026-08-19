const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const P = require("pino");
const QRCode = require("qrcode");

const {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
} = require("@whiskeysockets/baileys");

// ============================================================
// CONFIG
// ============================================================

const CONFIG = {
  targetGroupId: "BURAYA_GRUP_ID",

  morningTime: "07:00",
  noonTime: "12:00",
  afternoonTime: "15:00",
  eveningTime: "19:00",
  nightTime: "00:00",

  timezone: "Europe/Istanbul",
};

// ============================================================
// DOSYALAR
// ============================================================

const AUTH_DIR = path.join(
  __dirname,
  "auth_info_baileys",
);

const MESSAGES_FILE = path.join(
  __dirname,
  "messages.json",
);

const SETTINGS_FILE = path.join(
  __dirname,
  "settings.json",
);

const SENT_MESSAGES_FILE = path.join(
  __dirname,
  "sent-messages.json",
);

const PUBLIC_DIR = path.join(
  __dirname,
  "public",
);

// ============================================================
// AYARLAR
// ============================================================

const RECONNECT_DELAY_MS = 5_000;

// Scheduler artık 5 saniyede bir kontrol ediyor.
const CHECK_INTERVAL_MS = 5_000;

const PLACEHOLDER_GROUP_ID =
  "BURAYA_GRUP_ID";

const PORT = Number(
  process.env.PORT || 5000,
);

// ============================================================
// GLOBAL DURUM
// ============================================================

let socket = null;

let reconnectTimer = null;

let lastSentMessageByCategory = {};

let botEnabled = true;

let connectionState =
  "disconnected";

let qrDataUrl = null;

let connectedAccount = null;

let lastConnectionError = null;

let groups = [];

let sentMessages = [];

// Aynı gün aynı kategorinin
// iki kez gönderilmesini engeller.
const sentScheduleKeys = new Set();

// Scheduler'ın son kontrol ettiği dakika.
// Gereksiz log spamini azaltır.
let lastSchedulerMinute = null;

const API_ERROR_MESSAGE =
  "Sunucudan geçerli cevap alınamadı.";

// ============================================================
// LOG
// ============================================================

function log(message) {
  console.log(
    `[${new Date().toLocaleTimeString(
      "tr-TR",
    )}] ${message}`,
  );
}

// ============================================================
// JSON
// ============================================================

function loadJsonFile(
  filePath,
  fallback,
) {
  try {
    return JSON.parse(
      fs.readFileSync(
        filePath,
        "utf8",
      ),
    );
  } catch {
    return fallback;
  }
}

function saveJsonFile(
  filePath,
  value,
) {
  try {
    fs.writeFileSync(
      filePath,
      `${JSON.stringify(
        value,
        null,
        2,
      )}\n`,
      "utf8",
    );

    return true;
  } catch (error) {
    log(
      `JSON kaydetme hatası (${path.basename(
        filePath,
      )}): ${error.message}`,
    );

    return false;
  }
}

// ============================================================
// SETTINGS
// ============================================================

function loadPersistedSettings() {
  const settings =
    loadJsonFile(
      SETTINGS_FILE,
      {},
    );

  if (
    !settings ||
    typeof settings !== "object"
  ) {
    return;
  }

  const timeKeys = [
    "morningTime",
    "noonTime",
    "afternoonTime",
    "eveningTime",
    "nightTime",
  ];

  for (const key of [
    "targetGroupId",
    ...timeKeys,
  ]) {
    if (
      typeof settings[key] ===
        "string" &&
      settings[key].trim()
    ) {
      CONFIG[key] =
        settings[key].trim();
    }
  }

  if (
    typeof settings.botEnabled ===
    "boolean"
  ) {
    botEnabled =
      settings.botEnabled;
  }
}

function persistSettings() {
  return saveJsonFile(
    SETTINGS_FILE,
    {
      targetGroupId:
        CONFIG.targetGroupId,

      morningTime:
        CONFIG.morningTime,

      noonTime:
        CONFIG.noonTime,

      afternoonTime:
        CONFIG.afternoonTime,

      eveningTime:
        CONFIG.eveningTime,

      nightTime:
        CONFIG.nightTime,

      botEnabled,
    },
  );
}

// ============================================================
// MESAJ GEÇMİŞİ
// ============================================================

function loadSentMessages() {
  const history =
    loadJsonFile(
      SENT_MESSAGES_FILE,
      [],
    );

  sentMessages =
    Array.isArray(history)
      ? history.slice(0, 10)
      : [];
}

function recordSentMessage(
  category,
  text,
  automatic = false,
) {
  sentMessages.unshift({
    time: new Date().toISOString(),
    category,
    text,
    automatic,
  });

  sentMessages =
    sentMessages.slice(0, 10);

  saveJsonFile(
    SENT_MESSAGES_FILE,
    sentMessages,
  );
}

// ============================================================
// CONNECTION
// ============================================================

function getConnectionStatus() {
  const allowed = [
    "connecting",
    "qr",
    "connected",
    "disconnected",
    "error",
  ];

  return allowed.includes(
    connectionState,
  )
    ? connectionState
    : "disconnected";
}

// ============================================================
// API RESPONSE
// ============================================================

function sendJson(
  response,
  statusCode,
  payload,
) {
  response
    .status(statusCode)
    .type("application/json");

  return response.json(
    payload,
  );
}

function sendSuccess(
  response,
  data,
) {
  return sendJson(
    response,
    200,
    {
      success: true,
      data,
    },
  );
}

function sendFailure(
  response,
  statusCode,
  error,
) {
  return sendJson(
    response,
    statusCode,
    {
      success: false,
      error:
        error ||
        API_ERROR_MESSAGE,
    },
  );
}

// ============================================================
// API LOG
// ============================================================

function installApiLogging(app) {
  app.use(
    (
      request,
      response,
      next,
    ) => {
      if (
        !request.path.startsWith(
          "/api",
        )
      ) {
        return next();
      }

      response.on(
        "finish",
        () => {
          log(
            `${request.method} ${request.originalUrl} -> ${response.statusCode}`,
          );
        },
      );

      return next();
    },
  );
}

// ============================================================
// REPLIT BOT-API UYUMLULUĞU
// ============================================================

function installPreviewApiPrefix(
  app,
) {
  app.use(
    (
      request,
      _response,
      next,
    ) => {
      if (
        request.url ===
          "/bot-api" ||
        request.url.startsWith(
          "/bot-api/",
        )
      ) {
        request.url =
          `/api${request.url.slice(
            "/bot-api".length,
          )}`;
      }

      next();
    },
  );
}

// ============================================================
// API TEST
// ============================================================

async function runApiSmokeTests() {
  const endpoints = [
    "/api/status",
    "/api/qr",
    "/api/groups",
  ];

  for (const endpoint of endpoints) {
    try {
      const response =
        await fetch(
          `http://127.0.0.1:${PORT}${endpoint}`,
          {
            headers: {
              Accept:
                "application/json",
            },
          },
        );

      const contentType =
        response.headers.get(
          "content-type",
        ) || "unknown";

      const body =
        await response.text();

      log(
        `API TEST ${endpoint} -> STATUS: ${response.status} CONTENT-TYPE: ${contentType} BYTES: ${Buffer.byteLength(
          body,
        )}`,
      );
    } catch (error) {
      log(
        `API TEST ${endpoint} -> ERROR: ${error.message}`,
      );
    }
  }
}

// ============================================================
// GROUP
// ============================================================

function isTargetGroup(
  groupId,
) {
  return (
    typeof groupId ===
      "string" &&
    groupId.endsWith(
      "@g.us",
    ) &&
    CONFIG.targetGroupId !==
      PLACEHOLDER_GROUP_ID &&
    groupId ===
      CONFIG.targetGroupId
  );
}

function isTargetConfigured() {
  return Boolean(
    CONFIG.targetGroupId &&
      CONFIG.targetGroupId !==
        PLACEHOLDER_GROUP_ID &&
      CONFIG.targetGroupId.endsWith(
        "@g.us",
      ),
  );
}

function commandsAreAllowedIn(
  groupId,
) {
  return (
    !isTargetConfigured() ||
    isTargetGroup(groupId)
  );
}

// ============================================================
// MESAJLAR
// ============================================================

function readMessages() {
  try {
    const data =
      JSON.parse(
        fs.readFileSync(
          MESSAGES_FILE,
          "utf8",
        ),
      );

    if (
      !data ||
      typeof data !== "object"
    ) {
      throw new Error(
        "messages.json bir nesne içermeli.",
      );
    }

    return data;
  } catch (error) {
    log(
      `messages.json okunamadı: ${error.message}`,
    );

    return {};
  }
}

// ============================================================
// RASTGELE MESAJ
// ============================================================

function getRandomMessage(
  category,
) {
  const data =
    readMessages();

  const messages =
    data[category];

  if (
    !Array.isArray(messages) ||
    messages.length === 0
  ) {
    log(
      `"${category}" kategorisinde mesaj bulunamadı.`,
    );

    return null;
  }

  const allTextMessages =
    messages.filter(
      (message) =>
        typeof message ===
          "string" &&
        message.trim(),
    );

  if (
    allTextMessages.length ===
    0
  ) {
    log(
      `"${category}" kategorisinde geçerli metin bulunamadı.`,
    );

    return null;
  }

  const previous =
    lastSentMessageByCategory[
      category
    ];

  let choices =
    allTextMessages;

  if (
    allTextMessages.length > 1
  ) {
    const filtered =
      allTextMessages.filter(
        (message) =>
          message !== previous,
      );

    if (filtered.length > 0) {
      choices = filtered;
    }
  }

  const index =
    Math.floor(
      Math.random() *
        choices.length,
    );

  const message =
    choices[index];

  lastSentMessageByCategory[
    category
  ] = message;

  return message;
}

// ============================================================
// TÜRKİYE SAATİ
// ============================================================

function getTimeParts() {
  const parts =
    new Intl.DateTimeFormat(
      "en-GB",
      {
        timeZone:
          CONFIG.timezone,

        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",

        hourCycle: "h23",
      },
    ).formatToParts(
      new Date(),
    );

  return Object.fromEntries(
    parts
      .filter(
        ({
          type,
        }) =>
          type !==
          "literal",
      )
      .map(
        ({
          type,
          value,
        }) => [
          type,
          value,
        ],
      ),
  );
}

function getLocalDateKey() {
  const {
    year,
    month,
    day,
  } = getTimeParts();

  return `${year}-${month}-${day}`;
}

function getLocalMinuteKey() {
  const {
    year,
    month,
    day,
    hour,
    minute,
  } = getTimeParts();

  return `${year}-${month}-${day} ${hour}:${minute}`;
}

// ============================================================
// ZAMANLI MESAJLAR
// ============================================================

function getConfiguredSchedules() {
  return {
    morning:
      CONFIG.morningTime,

    noon:
      CONFIG.noonTime,

    afternoon:
      CONFIG.afternoonTime,

    evening:
      CONFIG.eveningTime,

    night:
      CONFIG.nightTime,
  };
}

// ============================================================
// MESAJ GÖNDER
// ============================================================

async function sendToTarget(
  text,
  category = "test",
  automatic = false,
) {
  if (
    !isTargetConfigured()
  ) {
    throw new Error(
      "Hedef grup seçilmedi.",
    );
  }

  if (
    !socket ||
    connectionState !==
      "connected"
  ) {
    throw new Error(
      "WhatsApp bağlı değil.",
    );
  }

  if (!botEnabled) {
    throw new Error(
      "Bot pasif durumda.",
    );
  }

  const target =
    CONFIG.targetGroupId;

  log(
    `Mesaj gönderiliyor -> ${target}`,
  );

  await socket.sendMessage(
    target,
    {
      text,
    },
  );

  recordSentMessage(
    category,
    text,
    automatic,
  );

  return text;
}

// ============================================================
// SCHEDULER
// ============================================================

async function checkSchedule() {
  const localMinute =
    getLocalMinuteKey();

  /*
   * Aynı dakika içerisinde scheduler
   * defalarca çalışabilir ama logu
   * sadece bir kez yaz.
   */
  if (
    localMinute !==
    lastSchedulerMinute
  ) {
    lastSchedulerMinute =
      localMinute;

    const {
      hour,
      minute,
    } = getTimeParts();

    log(
      `Scheduler kontrolü: ${hour}:${minute} | Bot: ${
        botEnabled
          ? "AKTİF"
          : "PASİF"
      } | WhatsApp: ${connectionState}`,
    );
  }

  /*
   * Bağlantı yoksa çık.
   */
  if (
    !socket ||
    connectionState !==
      "connected"
  ) {
    return;
  }

  /*
   * Bot pasifse çık.
   */
  if (!botEnabled) {
    return;
  }

  /*
   * Hedef grup yoksa çık.
   */
  if (!isTargetConfigured()) {
    return;
  }

  const {
    hour,
    minute,
  } = getTimeParts();

  const currentTime =
    `${hour}:${minute}`;

  const dateKey =
    getLocalDateKey();

  const schedules =
    getConfiguredSchedules();

  for (const [
    category,
    scheduledTime,
  ] of Object.entries(
    schedules,
  )) {
    /*
     * Ayarlanmamış veya hatalı
     * saat varsa atla.
     */
    if (
      !isValidTime(
        scheduledTime,
      )
    ) {
      continue;
    }

    const scheduleKey =
      `${dateKey}:${category}:${scheduledTime}`;

    /*
     * Saat eşleşmiyorsa devam et.
     */
    if (
      scheduledTime !==
      currentTime
    ) {
      continue;
    }

    /*
     * Bu görev bugün bu saatte
     * zaten gönderildiyse tekrar gönderme.
     */
    if (
      sentScheduleKeys.has(
        scheduleKey,
      )
    ) {
      continue;
    }

    log(
      `⏰ Zamanlı mesaj bulundu: ${category} -> ${scheduledTime}`,
    );

    const message =
      getRandomMessage(
        category,
      );

    /*
     * Kategori boşsa hemen
     * sonsuza kadar denemesin.
     */
    if (!message) {
      log(
        `⚠️ ${category} kategorisinde gönderilecek mesaj yok.`,
      );

      sentScheduleKeys.add(
        scheduleKey,
      );

      continue;
    }

    try {
      await sendToTarget(
        message,
        category,
        true,
      );

      /*
       * Başarılı gönderimden SONRA
       * key ekleniyor.
       *
       * Böylece gönderim başarısız
       * olursa aynı dakika içerisinde
       * tekrar deneyebilir.
       */
      sentScheduleKeys.add(
        scheduleKey,
      );

      log(
        `✅ Otomatik mesaj gönderildi | ${category} | ${scheduledTime}`,
      );

      log(
        `📨 Mesaj: ${message}`,
      );
    } catch (error) {
      log(
        `❌ Otomatik mesaj gönderilemedi | ${category}: ${error.message}`,
      );
    }
  }

  /*
   * Eski scheduler kayıtlarını temizle.
   */
  if (
    sentScheduleKeys.size >
    100
  ) {
    const today =
      getLocalDateKey();

    for (const key of sentScheduleKeys) {
      if (
        !key.startsWith(today)
      ) {
        sentScheduleKeys.delete(
          key,
        );
      }
    }
  }
}

// ============================================================
// KOMUTLAR
// ============================================================

function printHelp() {
  return [
    "Mevcut komutlar:",
    "!ping - Botun çalıştığını kontrol eder.",
    "!help - Bu yardım mesajını gösterir.",
    "!groupid - Bulunduğun grubun ID'sini gösterir.",
  ].join("\n");
}

// ============================================================
// GRUPLARI LİSTELE
// ============================================================

async function printGroups(
  currentSocket,
) {
  try {
    const groupData =
      await currentSocket.groupFetchAllParticipating();

    const groupList =
      Object.values(
        groupData,
      ).sort((a, b) =>
        (
          a.subject || ""
        ).localeCompare(
          b.subject || "",
          "tr",
        ),
      );

    groups =
      groupList.map(
        (group) => ({
          id: group.id,
          subject:
            group.subject ||
            "(isimsiz grup)",
        }),
      );

    log(
      `Toplam ${groupList.length} WhatsApp grubu bulundu:`,
    );

    if (
      groupList.length ===
      0
    ) {
      log(
        "Katıldığın grup bulunamadı.",
      );

      return;
    }

    for (const group of groupList) {
      console.log(
        `- ${
          group.subject ||
          "(isimsiz grup)"
        } | ${group.id}`,
      );
    }

    if (
      !isTargetConfigured()
    ) {
      log(
        "Bir grubu hedef yapmak için panelden grup seç.",
      );
    } else {
      log(
        `Hedef grup: ${CONFIG.targetGroupId}`,
      );
    }
  } catch (error) {
    log(
      `Gruplar listelenemedi: ${error.message}`,
    );
  }
}

// ============================================================
// GELEN MESAJLAR
// ============================================================

async function handleIncomingMessage(
  message,
) {
  if (!botEnabled) {
    return;
  }

  const remoteJid =
    message.key?.remoteJid;

  const text =
    message.message
      ?.conversation ||
    message.message
      ?.extendedTextMessage
      ?.text ||
    "";

  if (
    !remoteJid?.endsWith(
      "@g.us",
    ) ||
    !text.trim()
  ) {
    return;
  }

  const command =
    text
      .trim()
      .toLowerCase()
      .split(/\s+/)[0];

  if (
    !commandsAreAllowedIn(
      remoteJid,
    )
  ) {
    return;
  }

  if (
    command === "!ping"
  ) {
    await socket.sendMessage(
      remoteJid,
      {
        text: "Pong 🫡",
      },
    );
  } else if (
    command === "!help"
  ) {
    await socket.sendMessage(
      remoteJid,
      {
        text: printHelp(),
      },
    );
  } else if (
    command === "!groupid"
  ) {
    await socket.sendMessage(
      remoteJid,
      {
        text: `Bu grubun ID'si:\n${remoteJid}`,
      },
    );
  }
}

// ============================================================
// RECONNECT
// ============================================================

function scheduleReconnect() {
  if (reconnectTimer) {
    return;
  }

  reconnectTimer =
    setTimeout(
      () => {
        reconnectTimer =
          null;

        connectToWhatsApp().catch(
          (error) => {
            log(
              `Yeniden bağlanma hatası: ${error.message}`,
            );
          },
        );
      },
      RECONNECT_DELAY_MS,
    );
}

// ============================================================
// WHATSAPP
// ============================================================

async function connectToWhatsApp() {
  const {
    state,
    saveCreds,
  } =
    await useMultiFileAuthState(
      AUTH_DIR,
    );

  let version;

  try {
    ({
      version,
    } =
      await fetchLatestBaileysVersion());
  } catch {
    log(
      "Baileys sürümü alınamadı; varsayılan sürüm kullanılacak.",
    );
  }

  log(
    "WhatsApp bağlanıyor...",
  );

  connectionState =
    "connecting";

  lastConnectionError =
    null;

  socket =
    makeWASocket({
      version,

      auth: {
        creds:
          state.creds,

        keys:
          makeCacheableSignalKeyStore(
            state.keys,
            P({
              level:
                "silent",
            }),
          ),
      },

      browser:
        Browsers.ubuntu(
          "WhatsApp Grup Botu",
        ),

      printQRInTerminal:
        false,

      logger:
        P({
          level:
            "silent",
        }),

      markOnlineOnConnect:
        false,

      generateHighQualityLinkPreview:
        false,
    });

  socket.ev.on(
    "creds.update",
    saveCreds,
  );

  socket.ev.on(
    "connection.update",
    async (update) => {
      const {
        connection,
        lastDisconnect,
        qr,
      } = update;

      if (qr) {
        connectionState =
          "qr";

        try {
          qrDataUrl =
            await QRCode.toDataURL(
              qr,
              {
                width: 360,
                margin: 2,

                color: {
                  dark: "#111827",
                  light:
                    "#ffffff",
                },
              },
            );

          log(
            "Web panel için QR kodu hazır.",
          );
        } catch (error) {
          connectionState =
            "error";

          lastConnectionError =
            `QR oluşturulamadı: ${error.message}`;

          log(
            lastConnectionError,
          );
        }
      }

      if (
        connection ===
        "open"
      ) {
        connectionState =
          "connected";

        qrDataUrl = null;

        connectedAccount =
          socket.user
            ? {
                id: socket.user
                  .id,

                name:
                  socket.user
                    .name ||
                  socket.user
                    .verifiedName ||
                  "WhatsApp hesabı",
              }
            : null;

        lastConnectionError =
          null;

        log(
          "WhatsApp bağlandı.",
        );

        await printGroups(
          socket,
        );

        /*
         * Bağlantı geldiğinde
         * scheduler hemen bir kez kontrol edilir.
         */
        await checkSchedule();
      }

      if (
        connection ===
        "close"
      ) {
        connectionState =
          "disconnected";

        qrDataUrl = null;

        connectedAccount =
          null;

        const statusCode =
          lastDisconnect
            ?.error
            ?.output
            ?.statusCode;

        const loggedOut =
          statusCode ===
          DisconnectReason.loggedOut;

        if (loggedOut) {
          lastConnectionError =
            "WhatsApp oturumu kapatıldı.";

          log(
            "WhatsApp oturumu kapatıldı.",
          );

          return;
        }

        lastConnectionError =
          "WhatsApp bağlantısı koptu.";

        log(
          "WhatsApp bağlantısı koptu; yeniden bağlanılacak...",
        );

        scheduleReconnect();
      }
    },
  );

  socket.ev.on(
    "messages.upsert",
    async ({
      messages,
      type,
    }) => {
      if (
        type !== "notify"
      ) {
        return;
      }

      for (const message of messages) {
        try {
          await handleIncomingMessage(
            message,
          );
        } catch (error) {
          log(
            `Komut işlenemedi: ${error.message}`,
          );
        }
      }
    },
  );
}

// ============================================================
// MESAJ SAYILARI
// ============================================================

function getMessageCounts() {
  const messageData =
    readMessages();

  const categories = [
    [
      "morning",
      "Günaydın",
    ],
    [
      "noon",
      "Öğlen",
    ],
    [
      "afternoon",
      "Öğleden Sonra",
    ],
    [
      "evening",
      "Akşam",
    ],
    [
      "night",
      "İyi geceler",
    ],
    [
      "romantic",
      "Romantik",
    ],
    [
      "funny",
      "Komik",
    ],
    [
      "longing",
      "Özlem",
    ],
    [
      "compliment",
      "İltifat",
    ],
  ];

  return categories.map(
    ([key, label]) => ({
      key,
      label,

      count:
        Array.isArray(
          messageData[key],
        )
          ? messageData[key]
              .length
          : 0,
    }),
  );
}

// ============================================================
// HEDEF GRUP
// ============================================================

function getTargetGroup() {
  return (
    groups.find(
      (group) =>
        group.id ===
        CONFIG.targetGroupId,
    ) || null
  );
}

// ============================================================
// STATUS
// ============================================================

function getStatusPayload() {
  const status =
    getConnectionStatus();

  return {
    status,

    connectionState,

    connected:
      status ===
      "connected",

    botEnabled,

    qrAvailable:
      Boolean(qrDataUrl),

    connectedAccount,

    phone:
      connectedAccount?.id ||
      null,

    targetGroup: {
      id:
        CONFIG.targetGroupId,

      name:
        getTargetGroup()
          ?.subject ||
        null,

      configured:
        isTargetConfigured(),
    },

    schedule: {
      morning:
        CONFIG.morningTime,

      noon:
        CONFIG.noonTime,

      afternoon:
        CONFIG.afternoonTime,

      evening:
        CONFIG.eveningTime,

      night:
        CONFIG.nightTime,

      timezone:
        CONFIG.timezone,
    },

    groupCount:
      groups.length,

    messageCounts:
      getMessageCounts(),

    recentMessages:
      sentMessages,

    error:
      lastConnectionError,
  };
}

// ============================================================
// SAAT VALIDASYON
// ============================================================

function isValidTime(
  value,
) {
  return (
    typeof value ===
      "string" &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(
      value,
    )
  );
}

// ============================================================
// PANEL MESAJ
// ============================================================

async function sendPanelMessage(
  category,
) {
  if (
    category ===
    "test"
  ) {
    return sendToTarget(
      "Bot test mesajı başarılı.",
      "test",
    );
  }

  const message =
    getRandomMessage(
      category,
    );

  if (!message) {
    throw new Error(
      `"${category}" kategorisinde mesaj bulunamadı.`,
    );
  }

  return sendToTarget(
    message,
    category,
  );
}

// ============================================================
// WEB SERVER
// ============================================================

function startWebServer() {
  const app =
    express();

  installPreviewApiPrefix(
    app,
  );

  installApiLogging(
    app,
  );

  app.use(
    express.json({
      limit:
        "32kb",
    }),
  );

  app.use(
    express.static(
      PUBLIC_DIR,
    ),
  );

  // ========================================================
  // STATUS
  // ========================================================

  app.get(
    "/api/status",
    (_request, response) => {
      return sendSuccess(
        response,
        getStatusPayload(),
      );
    },
  );

  // ========================================================
  // QR
  // ========================================================

  app.get(
    "/api/qr",
    (_request, response) => {
      return sendSuccess(
        response,
        {
          available:
            Boolean(
              qrDataUrl,
            ) &&
            connectionState ===
              "qr",

          qr:
            qrDataUrl,

          connected:
            connectionState ===
            "connected",
        },
      );
    },
  );

  // ========================================================
  // GROUPS
  // ========================================================

  app.get(
    "/api/groups",
    async (
      _request,
      response,
    ) => {
      if (
        socket &&
        connectionState ===
          "connected"
      ) {
        await printGroups(
          socket,
        );
      }

      return sendSuccess(
        response,
        {
          connected:
            connectionState ===
            "connected",

          groups,

          targetGroupId:
            CONFIG.targetGroupId,
        },
      );
    },
  );

  // ========================================================
  // SETTINGS
  // ========================================================

  app.get(
    "/api/settings",
    (_request, response) => {
      return sendSuccess(
        response,
        {
          targetGroupId:
            CONFIG.targetGroupId,

          morningTime:
            CONFIG.morningTime,

          noonTime:
            CONFIG.noonTime,

          afternoonTime:
            CONFIG.afternoonTime,

          eveningTime:
            CONFIG.eveningTime,

          nightTime:
            CONFIG.nightTime,

          timezone:
            CONFIG.timezone,

          botEnabled,
        },
      );
    },
  );

  // ========================================================
  // MESSAGES
  // ========================================================

  app.get(
    "/api/messages",
    (_request, response) => {
      return sendSuccess(
        response,
        {
          categories:
            getMessageCounts(),

          recentMessages:
            sentMessages,
        },
      );
    },
  );

  // ========================================================
  // GRUP SEÇ
  // ========================================================

  app.post(
    "/api/group",
    (
      request,
      response,
    ) => {
      const {
        groupId,
      } =
        request.body ||
        {};

      if (
        typeof groupId !==
          "string" ||
        !groupId.endsWith(
          "@g.us",
        ) ||
        (
          groups.length >
            0 &&
          !groups.some(
            (group) =>
              group.id ===
              groupId,
          )
        )
      ) {
        return sendFailure(
          response,
          400,
          "Geçerli bir WhatsApp grubu seçilmedi.",
        );
      }

      CONFIG.targetGroupId =
        groupId;

      persistSettings();

      log(
        `Hedef grup değiştirildi: ${groupId}`,
      );

      return sendSuccess(
        response,
        {
          message:
            "Hedef grup kaydedildi.",

          targetGroup:
            getTargetGroup(),
        },
      );
    },
  );

  // ========================================================
  // BOT TOGGLE
  // ========================================================

  app.post(
    "/api/bot/toggle",
    (
      request,
      response,
    ) => {
      const bodyEnabled =
        request.body
          ?.enabled;

      botEnabled =
        typeof bodyEnabled ===
        "boolean"
          ? bodyEnabled
          : !botEnabled;

      persistSettings();

      log(
        `Bot durumu: ${
          botEnabled
            ? "AKTİF"
            : "PASİF"
        }`,
      );

      return sendSuccess(
        response,
        {
          enabled:
            botEnabled,

          message:
            botEnabled
              ? "Bot aktif edildi."
              : "Bot pasif edildi.",
        },
      );
    },
  );

  // ========================================================
  // TEST MESAJI
  // ========================================================

  app.post(
    "/api/test-message",
    async (
      _request,
      response,
    ) => {
      try {
        const message =
          await sendPanelMessage(
            "test",
          );

        return sendSuccess(
          response,
          {
            message:
              "Test mesajı gönderildi.",

            sentText:
              message,
          },
        );
      } catch (error) {
        return sendFailure(
          response,
          400,
          error.message,
        );
      }
    },
  );

  // ========================================================
  // KATEGORİ MESAJI
  // ========================================================

  app.post(
    "/api/send-message",
    async (
      request,
      response,
    ) => {
      const category =
        request.body
          ?.category;

      const allowed = [
        "test",
        "morning",
        "noon",
        "afternoon",
        "evening",
        "night",
      ];

      if (
        !allowed.includes(
          category,
        )
      ) {
        return sendFailure(
          response,
          400,
          "Geçersiz mesaj türü.",
        );
      }

      try {
        const message =
          await sendPanelMessage(
            category,
          );

        return sendSuccess(
          response,
          {
            message:
              "Mesaj gönderildi.",

            sentText:
              message,
          },
        );
      } catch (error) {
        return sendFailure(
          response,
          400,
          error.message,
        );
      }
    },
  );

  // ========================================================
  // ZAMANLAMA
  // ========================================================

  app.post(
    "/api/schedule",
    (
      request,
      response,
    ) => {
      const {
        morning,
        noon,
        afternoon,
        evening,
        night,
      } =
        request.body ||
        {};

      const allTimes =
        [
          morning,
          noon,
          afternoon,
          evening,
          night,
        ];

      if (
        !allTimes.every(
          isValidTime,
        )
      ) {
        return sendFailure(
          response,
          400,
          "Saatleri SS:DD biçiminde gir.",
        );
      }

      CONFIG.morningTime =
        morning;

      CONFIG.noonTime =
        noon;

      CONFIG.afternoonTime =
        afternoon;

      CONFIG.eveningTime =
        evening;

      CONFIG.nightTime =
        night;

      /*
       * Saatler değiştirildiğinde
       * bugünkü eski schedule key'lerini
       * temizliyoruz.
       */
      sentScheduleKeys.clear();

      persistSettings();

      log(
        `Zamanlama güncellendi: ${morning} | ${noon} | ${afternoon} | ${evening} | ${night}`,
      );

      return sendSuccess(
        response,
        {
          message:
            "Zamanlama ayarları kaydedildi.",
        },
      );
    },
  );

  // ========================================================
  // API 404
  // ========================================================

  app.use(
    "/api",
    (
      _request,
      response,
    ) => {
      return sendFailure(
        response,
        404,
        "API endpoint bulunamadı.",
      );
    },
  );

  // ========================================================
  // FRONTEND
  // ========================================================

  app.use(
    (
      _request,
      response,
    ) => {
      response.sendFile(
        path.join(
          PUBLIC_DIR,
          "index.html",
        ),
      );
    },
  );

  // ========================================================
  // ERROR HANDLER
  // ========================================================

  app.use(
    (
      error,
      request,
      response,
      next,
    ) => {
      log(
        `Express hatası: ${error.message}`,
      );

      if (
        request.path.startsWith(
          "/api",
        )
      ) {
        return sendFailure(
          response,
          error.statusCode ||
            500,
          error.message ||
            API_ERROR_MESSAGE,
        );
      }

      next(error);
    },
  );

  // ========================================================
  // SERVER
  // ========================================================

  app.listen(
    PORT,
    "0.0.0.0",
    () => {
      log(
        `Web panel hazır: http://0.0.0.0:${PORT}`,
      );

      log(
        "API rotaları hazır: /api/status, /api/qr, /api/groups, /api/settings",
      );

      log(
        `Scheduler aktif. Kontrol aralığı: ${CHECK_INTERVAL_MS / 1000} saniye`,
      );

      log(
        `Saat dilimi: ${CONFIG.timezone}`,
      );

      log(
        `Zamanlar: Günaydın=${CONFIG.morningTime}, Öğlen=${CONFIG.noonTime}, Öğleden Sonra=${CONFIG.afternoonTime}, Akşam=${CONFIG.eveningTime}, Gece=${CONFIG.nightTime}`,
      );

      runApiSmokeTests().catch(
        (error) => {
          log(
            `API smoke test hatası: ${error.message}`,
          );
        },
      );
    },
  );
}

// ============================================================
// BAŞLANGIÇ
// ============================================================

loadPersistedSettings();

loadSentMessages();

startWebServer();

log(
  "WhatsApp Grup Botu başlatılıyor...",
);

log(
  isTargetConfigured()
    ? `Hedef grup: ${CONFIG.targetGroupId}`
    : "Hedef grup seçilmedi; gruplar listelenecek.",
);

log(
  `Saat dilimi: ${CONFIG.timezone}`,
);

log(
  `Günlük mesaj saatleri: ${CONFIG.morningTime}, ${CONFIG.noonTime}, ${CONFIG.afternoonTime}, ${CONFIG.eveningTime}, ${CONFIG.nightTime}`,
);

// ============================================================
// SCHEDULER BAŞLAT
// ============================================================

setInterval(
  () => {
    checkSchedule().catch(
      (error) => {
        log(
          `❌ Zamanlayıcı hatası: ${error.message}`,
        );
      },
    );
  },
  CHECK_INTERVAL_MS,
);

// ============================================================
// WHATSAPP BAŞLAT
// ============================================================

connectToWhatsApp().catch(
  (error) => {
    log(
      `Başlangıç hatası: ${error.message}`,
    );

    scheduleReconnect();
  },
);