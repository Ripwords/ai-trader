import { defineEventHandler } from 'h3'
import { engineStatuses } from '../../../llm/runner-client'

export default defineEventHandler(() => engineStatuses())
