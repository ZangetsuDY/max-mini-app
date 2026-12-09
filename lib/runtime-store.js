import {
  localCommand,
  localCompareAndSet,
  localPipeline
} from "./local-store.js";

const STORE_PREFIX = "lenenergo:max-mini-app";
const ONLINE_WINDOW_MS = 2 * 60 * 1000;

function getRedisConfig() {
  /*
    Vercel/Upstash integration can expose Redis as KV_REST_API_*.
    Prefer those automatically-created variables, then fall back to
    UPSTASH_REDIS_REST_* for manual setups.
  */
  const url =
    String(
      process.env.KV_REST_API_URL ||
      process.env.UPSTASH_REDIS_REST_URL ||
      ""
    ).replace(/\/+$/, "");

  const token =
    String(
      process.env.KV_REST_API_TOKEN ||
      process.env.UPSTASH_REDIS_REST_TOKEN ||
      ""
    );

  /*
    STORAGE_BACKEND=local — принудительно своё хранилище сервера, даже если
    переменные Redis заданы; STORAGE_BACKEND=redis (или пусто) — Redis,
    если он настроен.
  */
  const forceLocal = String(process.env.STORAGE_BACKEND || "").trim().toLowerCase() === "local";

  return {
    url,
    token,
    configured: Boolean(url && token) && !forceLocal
  };
}

/*
  Хранилище доступно всегда: внешний Redis (Upstash / Vercel KV), если он
  задан переменными окружения, иначе — собственное хранилище сервера
  (lib/local-store.js: файл на диске + резервная копия в S3).
*/
export function isRuntimeStoreConfigured() {
  return true;
}

export function runtimeStoreBackend() {
  return getRedisConfig().configured ? "redis" : "local";
}

/*
  Живая проверка хранилища: запись и чтение тестового ключа.
  Показывается в Центре управления, пишется в лог при запуске.
*/
export async function checkRuntimeStore() {
  const startedAt = Date.now();
  const backend = runtimeStoreBackend();
  const key = `${STORE_PREFIX}:healthcheck`;
  const value = String(startedAt);
  try {
    await redisCommand("SET", key, value, "EX", "300");
    const read = await redisCommand("GET", key);
    return {
      backend,
      ok: read === value,
      latencyMs: Date.now() - startedAt,
      error: read === value ? "" : "записанное значение не прочиталось"
    };
  } catch (error) {
    return {
      backend,
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function redisCommand(...args) {
  const config =
    getRedisConfig();

  if (!config.configured) {
    return localCommand(...args);
  }

  const response =
    await fetch(
      config.url,
      {
        method: "POST",
        headers: {
          Authorization:
            `Bearer ${config.token}`,
          "Content-Type":
            "application/json"
        },
        body: JSON.stringify(args),
        cache: "no-store"
      }
    );

  const payload =
    await response
      .json()
      .catch(() => null);

  if (!response.ok) {
    throw new Error(
      payload?.error ||
      `Redis HTTP ${response.status}`
    );
  }

  return payload?.result;
}

/*
  Пакет команд одним HTTP-запросом (Upstash / Vercel KV REST /pipeline).
  Возвращает массив результатов в том же порядке; ошибка отдельной
  команды возвращается как { error }.
*/
export async function redisPipeline(commands) {
  const list = Array.isArray(commands) ? commands : [];
  if (!list.length) return [];

  const config = getRedisConfig();
  if (!config.configured) {
    return localPipeline(list);
  }

  const response = await fetch(`${config.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(list),
    cache: "no-store"
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(payload)) {
    throw new Error(payload?.error || `Redis pipeline HTTP ${response.status}`);
  }

  return payload.map((item) => (item && "error" in item ? { error: item.error } : item?.result));
}

function userKey(username) {
  return (
    `${STORE_PREFIX}:user:` +
    String(username || "")
      .trim()
      .toLowerCase()
  );
}

const ONLINE_KEY =
  `${STORE_PREFIX}:online`;

const SYSTEM_STATE_KEY =
  `${STORE_PREFIX}:system:state`;

function safeParse(value, fallback = null) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return fallback;
  }

  if (typeof value === "object") {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeSystemState(value) {
  const parsed =
    safeParse(value, {}) || {};

  const allowedModes =
    new Set([
      "normal",
      "maintenance",
      "stopped"
    ]);

  const mode =
    allowedModes.has(parsed.mode)
      ? parsed.mode
      : "normal";

  return {
    mode,
    message:
      String(parsed.message || ""),
    changedAt:
      parsed.changedAt || null,
    changedBy:
      parsed.changedBy || null
  };
}

export async function getSystemState() {
  if (!isRuntimeStoreConfigured()) {
    return {
      mode: "normal",
      message: "",
      changedAt: null,
      changedBy: null,
      storageConfigured: false
    };
  }

  const raw =
    await redisCommand(
      "GET",
      SYSTEM_STATE_KEY
    );

  return {
    ...normalizeSystemState(raw),
    storageConfigured: true
  };
}

export async function setSystemState({
  mode,
  message = "",
  actor
}) {
  const allowedModes =
    new Set([
      "normal",
      "maintenance",
      "stopped"
    ]);

  if (!allowedModes.has(mode)) {
    throw new Error(
      "Недопустимый режим системы"
    );
  }

  const state = {
    mode,
    message:
      String(message || "")
        .trim()
        .slice(0, 500),
    changedAt:
      new Date().toISOString(),
    changedBy: {
      username:
        String(actor?.username || ""),
      fullName:
        String(actor?.fullName || "")
    }
  };

  await redisCommand(
    "SET",
    SYSTEM_STATE_KEY,
    JSON.stringify(state)
  );

  return {
    ...state,
    storageConfigured: true
  };
}

async function readUserRuntime(username) {
  if (!isRuntimeStoreConfigured()) {
    return null;
  }

  const raw =
    await redisCommand(
      "GET",
      userKey(username)
    );

  return safeParse(raw, null);
}

async function writeUserRuntime(
  username,
  data
) {
  await redisCommand(
    "SET",
    userKey(username),
    JSON.stringify(data)
  );
}

function makeRuntimeIdentity(user) {
  return {
    username:
      String(user?.username || ""),
    fullName:
      String(
        user?.fullName ||
        user?.username ||
        ""
      ),
    isDispatcher:
      Boolean(user?.isDispatcher),
    isDeveloper:
      Boolean(user?.isDeveloper)
  };
}

export async function recordLogin(user) {
  if (!isRuntimeStoreConfigured()) {
    return false;
  }

  const now =
    new Date().toISOString();

  const identity =
    makeRuntimeIdentity(user);

  const old =
    await readUserRuntime(
      identity.username
    ) || {};

  const data = {
    ...old,
    ...identity,
    firstLoginAt:
      old.firstLoginAt || now,
    lastLoginAt: now,
    lastSeenAt: now,
    lastLogoutAt:
      old.lastLogoutAt || null
  };

  await Promise.all([
    writeUserRuntime(
      identity.username,
      data
    ),
    redisCommand(
      "ZADD",
      ONLINE_KEY,
      Date.now(),
      identity.username.toLowerCase()
    )
  ]);

  return true;
}

export async function recordHeartbeat(user) {
  if (!isRuntimeStoreConfigured()) {
    return false;
  }

  const identity =
    makeRuntimeIdentity(user);

  const old =
    await readUserRuntime(
      identity.username
    ) || {};

  const now =
    new Date().toISOString();

  const data = {
    ...old,
    ...identity,
    firstLoginAt:
      old.firstLoginAt || now,
    lastLoginAt:
      old.lastLoginAt || now,
    lastSeenAt: now
  };

  await Promise.all([
    writeUserRuntime(
      identity.username,
      data
    ),
    redisCommand(
      "ZADD",
      ONLINE_KEY,
      Date.now(),
      identity.username.toLowerCase()
    )
  ]);

  return true;
}

export async function recordLogout(user) {
  if (!isRuntimeStoreConfigured()) {
    return false;
  }

  const identity =
    makeRuntimeIdentity(user);

  const old =
    await readUserRuntime(
      identity.username
    ) || {};

  const now =
    new Date().toISOString();

  const data = {
    ...old,
    ...identity,
    firstLoginAt:
      old.firstLoginAt || now,
    lastLoginAt:
      old.lastLoginAt || now,
    lastSeenAt:
      old.lastSeenAt || now,
    lastLogoutAt: now
  };

  await Promise.all([
    writeUserRuntime(
      identity.username,
      data
    ),
    redisCommand(
      "ZREM",
      ONLINE_KEY,
      identity.username.toLowerCase()
    )
  ]);

  return true;
}

export async function getPresenceSnapshot(
  configuredUsers = []
) {
  const now =
    Date.now();

  const cutoff =
    now - ONLINE_WINDOW_MS;

  if (!isRuntimeStoreConfigured()) {
    return {
      storageConfigured: false,
      onlineCount: 0,
      onlineWindowSeconds:
        Math.floor(
          ONLINE_WINDOW_MS / 1000
        ),
      users:
        configuredUsers.map(
          (user) => ({
            ...user,
            online: false,
            firstLoginAt: null,
            lastLoginAt: null,
            lastSeenAt: null,
            lastLogoutAt: null,
            lastSessionAt: null
          })
        )
    };
  }

  /*
    Убираем давно исчезнувшие heartbeat из online-set.
    Это не удаляет историю пользователя.
  */
  await redisCommand(
    "ZREMRANGEBYSCORE",
    ONLINE_KEY,
    "-inf",
    cutoff - 1
  );

  const onlineMembers =
    await redisCommand(
      "ZRANGEBYSCORE",
      ONLINE_KEY,
      cutoff,
      "+inf"
    ) || [];

  const onlineSet =
    new Set(
      onlineMembers.map(
        (value) =>
          String(value)
            .toLowerCase()
      )
    );

  const users =
    await Promise.all(
      configuredUsers.map(
        async (user) => {
          const runtime =
            await readUserRuntime(
              user.username
            );

          const normalized =
            String(user.username)
              .toLowerCase();

          const online =
            onlineSet.has(
              normalized
            );

          const lastSessionAt =
            runtime?.lastSeenAt ||
            runtime?.lastLoginAt ||
            null;

          return {
            ...user,
            online,
            firstLoginAt:
              runtime?.firstLoginAt ||
              null,
            lastLoginAt:
              runtime?.lastLoginAt ||
              null,
            lastSeenAt:
              runtime?.lastSeenAt ||
              null,
            lastLogoutAt:
              runtime?.lastLogoutAt ||
              null,
            lastSessionAt
          };
        }
      )
    );

  users.sort(
    (a, b) => {
      if (
        a.online !== b.online
      ) {
        return a.online ? -1 : 1;
      }

      const aTime =
        a.lastSessionAt
          ? Date.parse(
              a.lastSessionAt
            )
          : 0;

      const bTime =
        b.lastSessionAt
          ? Date.parse(
              b.lastSessionAt
            )
          : 0;

      return bTime - aTime;
    }
  );

  return {
    storageConfigured: true,
    onlineCount:
      users.filter(
        (user) => user.online
      ).length,
    onlineWindowSeconds:
      Math.floor(
        ONLINE_WINDOW_MS / 1000
      ),
    users
  };
}

export async function removeUserRuntime(
  username
) {
  if (!isRuntimeStoreConfigured()) {
    return false;
  }

  const normalized =
    String(username || "")
      .trim()
      .toLowerCase();

  if (!normalized) {
    return false;
  }

  await Promise.all([
    redisCommand(
      "DEL",
      userKey(normalized)
    ),
    redisCommand(
      "ZREM",
      ONLINE_KEY,
      normalized
    )
  ]);

  return true;
}

export async function compareAndSet(key, previous, value, ttl) {
  if (!getRedisConfig().configured) return localCompareAndSet(key, previous, value, ttl);
  const script = `local old = redis.call('GET', KEYS[1])
    if (old or '') ~= ARGV[1] then return 0 end
    if tonumber(ARGV[3]) > 0 then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
    else redis.call('SET', KEYS[1], ARGV[2]) end
    return 1`;
  const [result] = await redisPipeline([["EVAL", script, 1, key, previous ?? "", value, ttl || 0]]);
  if (result !== 0 && result !== 1) throw new Error(result?.error || "Ошибка записи архива");
  return result === 1;
}
