import fs from 'fs'
import os from 'os'
import path from 'path'
import type { QuotaInfo } from './types.js'

export interface Credit {
  provider: string
  type: 'api_key' | 'oauth'
  value?: string
  accountId?: string
  source?: TokenSource
}

export interface TokenSource {
  token(): Promise<string>
  refresh?(): Promise<void>
  getQuota?(): Promise<QuotaInfo>
}

// ── JWT expiry helper ───────────────────────────────────────────────
export function jwtExpiry(token: string): Date | null {
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    const payload = Buffer.from(parts[1]!, 'base64url').toString('utf-8')
    const claims = JSON.parse(payload)
    if (typeof claims.exp === 'number') {
      return new Date(claims.exp * 1000)
    }
  } catch {}
  return null
}

// ── Codex OAuth Source ──────────────────────────────────────────────
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'

export class CodexOAuthSource implements TokenSource {
  private filePath: string
  private fileData: {
    auth_mode?: string
    OPENAI_API_KEY?: string
    tokens: {
      id_token?: string
      access_token: string
      refresh_token: string
      account_id?: string
    }
    last_refresh?: string
  }

  constructor(filePath?: string) {
    this.filePath = filePath || path.join(os.homedir(), '.codex', 'auth.json')
    if (!fs.existsSync(this.filePath)) {
      throw new Error(`codex-oauth: file not found at ${this.filePath}`)
    }
    const data = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'))
    if (!data.tokens || (!data.tokens.access_token && !data.tokens.refresh_token)) {
      throw new Error(`codex-oauth: no tokens block in ${this.filePath}`)
    }
    this.fileData = data
  }

  accountId(): string {
    return this.fileData.tokens.account_id || ''
  }

  expired(): boolean {
    if (!this.fileData.tokens.access_token) return true
    const exp = jwtExpiry(this.fileData.tokens.access_token)
    if (!exp) return true
    return Date.now() + 60000 > exp.getTime()
  }

  async token(): Promise<string> {
    if (!this.expired()) {
      return this.fileData.tokens.access_token
    }
    if (!this.fileData.tokens.refresh_token) {
      throw new Error(`codex-oauth: access_token expired and no refresh_token in ${this.filePath}`)
    }
    await this.refresh()
    return this.fileData.tokens.access_token
  }

  async refresh(): Promise<void> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CODEX_CLIENT_ID,
      refresh_token: this.fileData.tokens.refresh_token,
    })

    const res = await fetch(CODEX_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    })

    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`codex-oauth refresh failed: ${res.status} ${errText}`)
    }

    const tok = (await res.json()) as any
    if (!tok.access_token) {
      throw new Error('codex-oauth token response missing access_token')
    }

    this.fileData.tokens.access_token = tok.access_token
    if (tok.refresh_token) {
      this.fileData.tokens.refresh_token = tok.refresh_token
    }
    if (tok.id_token) {
      this.fileData.tokens.id_token = tok.id_token
    }
    this.fileData.last_refresh = new Date().toISOString()
    this.save()
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.writeFileSync(this.filePath, JSON.stringify(this.fileData, null, 2) + '\n', 'utf-8')
  }

  async getQuota(): Promise<QuotaInfo> {
    const idToken = this.fileData.tokens.id_token
    if (!idToken) return {}
    const parts = idToken.split('.')
    if (parts.length < 2) return {}
    try {
      const payload = Buffer.from(parts[1]!, 'base64url').toString('utf-8')
      const claims = JSON.parse(payload)
      return {
        planType: claims['https://api.openai.com/auth.gpt_plan_type'] || claims['https://api.openai.com/auth.chatgpt_plan_type']
      }
    } catch {}
    return {}
  }
}

// ── Local Credits Detector ──────────────────────────────────────────
export function detectLocalCredits(): Credit[] {
  const credits: Credit[] = []

  // --- Codex / OpenAI ---
  const codexApiKey = process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY
  if (codexApiKey) {
    credits.push({ provider: 'codex', type: 'api_key', value: codexApiKey })
  } else {
    try {
      const codexSource = new CodexOAuthSource()
      credits.push({
        provider: 'codex',
        type: 'oauth',
        source: codexSource,
        accountId: codexSource.accountId(),
      })
    } catch {}
  }

  // --- Gemini direct API key ---
  if (process.env.GOOGLE_API_KEY) {
    credits.push({ provider: 'gemini', type: 'api_key', value: process.env.GOOGLE_API_KEY })
  }

  return credits
}
