import { aiSpendingSchema } from '../../../types/ai-spending'
import { saveAiSpendingSettings } from '../../lib/ai-spending'

export default defineEventHandler(async (event) => {
  const settings = await readValidatedBody(event, aiSpendingSchema.parse)
  await saveAiSpendingSettings(settings)
  return { settings }
})
