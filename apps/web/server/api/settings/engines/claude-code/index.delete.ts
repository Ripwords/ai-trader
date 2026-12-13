import { defineEventHandler } from 'h3'
import { engineSignOut } from '../_proxy'

export default defineEventHandler(engineSignOut('claude-code'))
