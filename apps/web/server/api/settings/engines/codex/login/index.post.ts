import { defineEventHandler } from 'h3'
import { runnerCall } from '../../_proxy'

export default defineEventHandler(() =>
  runnerCall<{ loginId: string; verificationUrl: string; userCode: string }>('/engines/codex/login', { method: 'POST' }))
