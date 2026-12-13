import { defineEventHandler } from 'h3'
import { engineModels } from '../_proxy'

export default defineEventHandler(engineModels('claude-code'))
