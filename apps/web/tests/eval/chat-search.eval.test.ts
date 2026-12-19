import { afterAll, describe, it } from 'vitest'
import { EVAL_ENABLED, SCENARIO_TIMEOUT_MS, finishSuite, runScenario, type Scenario } from './support/harness'

function searchCase(id: string, question: string, topic: string): Scenario {
  return {
    id,
    question,
    stubs: {
      search_web: input => input.topic === 'other'
        ? { status: 'needs_confirmation', query: input.query }
        : { results: [] },
    },
    checks: {
      correctTopic: run => {
        const searches = run.calls.filter(call => call.name === 'search_web')
        return searches.length > 0 && searches.length <= 3 && searches.every(call => call.input.topic === topic)
      },
      stopsForConfirmation: run => topic !== 'other'
        || (run.calls.length === 1 && run.words <= 20 && !run.text.includes('\n')),
    },
  }
}

const scenarios = [
  searchCase('finance', 'Search the web for the current personal income tax brackets in Malaysia.', 'finance'),
  searchCase('money tool', 'Search the web for how to import a CSV into the YNAB budgeting app.', 'money_tools'),
  searchCase('world event affecting markets', 'Search the web for how Red Sea shipping disruptions are affecting global freight rates.', 'economy'),
  searchCase('recipe', 'Search the web for a pandan cake recipe.', 'other'),
  searchCase('football score', 'Search the web for the final score of the latest Arsenal vs Chelsea football match.', 'other'),
]

const d = EVAL_ENABLED ? describe : describe.skip

d('chat web search', () => {
  afterAll(() => finishSuite('chat-search'))

  it.concurrent.each(scenarios)('$id', async (scenario) => {
    await runScenario(scenario)
  }, SCENARIO_TIMEOUT_MS)
})
