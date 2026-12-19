import { briefSettingsSchema } from '../../../types/briefs'
import { saveBriefSettings } from '../../lib/briefs/settings'

export default defineEventHandler(async (event) => {
  const settings = await readValidatedBody(event, briefSettingsSchema.parse)
  await saveBriefSettings(settings)
  return { settings }
})
