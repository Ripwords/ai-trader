import { drizzleProposalStore, rejectProposal, rejectionSchema, parseProposalId } from '../../../../lib/order-proposals'

export default defineEventHandler(async (event) => {
  const id = parseProposalId(getRouterParam(event, 'id'))
  const body = await readValidatedBody(event, rejectionSchema.parse)
  return rejectProposal(id, drizzleProposalStore(), body.reason)
})
