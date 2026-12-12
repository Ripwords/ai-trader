import { defineNitroPlugin } from 'nitropack/runtime'
import { envImportMessage, importLlmEnvOnce } from '../lib/llm-env-import'
import { ensureAgentsMigrated } from '../lib/agents'

export default defineNitroPlugin(() => {
  if (!process.env.DATABASE_URL) return
  importLlmEnvOnce(process.env)
    .then((outcome) => {
      const message = envImportMessage(outcome)
      if (message) console.info(message)
    })
    // After the env import, so a first start seeds agents from what it imported.
    .then(() => ensureAgentsMigrated())
    .then((outcome) => {
      if (outcome === 'migrated') console.info('[agents] created agents from the chat and quick model settings')
    })
    .catch((err: unknown) => {
      console.error('[llm] env import failed; it will retry on the next boot', err)
    })
})
