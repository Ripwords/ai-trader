import { getAiSpendingSettings } from '../../lib/ai-spending'

export default defineEventHandler(async () => ({ settings: await getAiSpendingSettings() }))
