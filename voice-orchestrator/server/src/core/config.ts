import { env } from './env';

export const config = {
  env: env.NODE_ENV,
  port: env.PORT,
  isProduction: env.NODE_ENV === 'production',
  isDevelopment: env.NODE_ENV === 'development',

  database: {
    url: env.DATABASE_URL,
  },

  redis: {
    url: env.REDIS_URL,
  },

  jwt: {
    secretKey: env.JWT_SECRET_KEY,
    algorithm: env.JWT_ALGORITHM as 'HS256',
    clockTolerance: 30,
  },

  superAdmin: {
    url: env.SUPERADMIN_URL,
  },

  providers: {
    omnidim: {
      apiUrl: env.OMNIDIM_API_URL,
      apiKey: env.OMNIDIM_API_KEY,
    },
    bolna: {
      apiUrl: env.BOLNA_API_URL,
      apiKey: env.BOLNA_API_KEY,
    },
    sarvam: {
      apiUrl: env.SARVAM_API_URL,
    },
  },

  llm: {
    openai: {
      apiKey: env.LLM_OPENAI_API_KEY,
      apiUrl: env.LLM_OPENAI_API_URL,
    },
    anthropic: {
      apiKey: env.LLM_ANTHROPIC_API_KEY,
      apiUrl: env.LLM_ANTHROPIC_API_URL,
    },
    google: {
      apiKey: env.LLM_GOOGLE_API_KEY,
      apiUrl: env.LLM_GOOGLE_API_URL,
    },
  },

  encryption: {
    key: env.ENCRYPTION_KEY,
    algorithm: 'aes-256-gcm' as const,
  },

  apiKey: {
    salt: env.API_KEY_SALT,
  },

  cors: {
    allowedOrigins: env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()),
  },

  ecosystem: {
    systemKey: env.CELIYO_SYSTEM_KEY,
    adminUrl: env.SUPERADMIN_URL,
    crmSpecUrl: 'https://crm.celiyo.com/api/schema/?format=json',
  },

  smarthr: {
    baseUrl: env.SMARTHR_WEBHOOK_BASE_URL.replace(/\/$/, ''),
    statusPath: env.SMARTHR_WEBHOOK_STATUS_PATH,
    completedPath: env.SMARTHR_WEBHOOK_COMPLETED_PATH,
    secret: env.SMARTHR_WEBHOOK_SECRET,
    timeoutMs: env.SMARTHR_WEBHOOK_TIMEOUT_MS,
  },

  publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/$/, ''),

  digicrm: {
    serviceSecret: env.DIGICRM_SERVICE_SECRET,
    webhookUrl: env.DIGICRM_WEBHOOK_URL,
    timeoutMs: 15_000,
  },

  rateLimit: {
    windowMs: 60 * 1000, // 1 minute
    defaultMax: 100,
    superAdminMax: 500,
    serviceMax: 600,
  },

  tenantDb: {
    maxCachedClients: 3,
    idleTimeoutMs: 5 * 60 * 1000, // 5 minutes
  },

  module: {
    name: 'voiceai',
  },
} as const;
