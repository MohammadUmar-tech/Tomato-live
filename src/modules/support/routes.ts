import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { bearer, limit, requireRole } from '../../lib/auth.js';
import { badRequest } from '../../lib/errors.js';
import { isGrounded, templateAnswer } from './answer.js';
import { runAgent } from './agent.js';
import { tools } from './tools.js';

export async function supportRoutes(app: FastifyInstance) {
  app.post<{ Body: { question?: string; message?: string; order_id?: string } }>('/api/support/ask', {
    config: limit(60),
    preValidation: requireRole('customer', 'admin'),
    schema: {
      tags: ['support'], security: bearer, summary: 'Ask "where is my order?" or "why is it late?"',
      body: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 500 },
          message: { type: 'string', minLength: 1, maxLength: 500 },
          order_id: { type: 'string', format: 'uuid', description: 'Defaults to your latest order' },
        },
        examples: [{ question: 'Where is my order?' }],
      },
    },
  }, async (req) => {
    const question = req.body.question ?? req.body.message;
    if (!question) throw badRequest('"question" is required');

    let orderId = req.body.order_id;
    if (!orderId) {
      const recent = await tools.list_my_orders(req.user);
      orderId = (recent.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? recent[0])?.id;
      if (!orderId) {
        return { answer: 'I could not find any order on your account.', order_id: null, status: null, source: 'rules', tool_calls: ['list_my_orders'] };
      }
    }
    // facts come from the database and are returned as structured fields whatever the text says
    const [facts, delay] = await Promise.all([tools.get_order(req.user, orderId), tools.get_delay_analysis(req.user, orderId)]);

    let answer = templateAnswer(facts, delay);
    let source: 'llm' | 'rules' = 'rules';
    let toolCalls = ['get_order', 'get_delay_analysis'];
    if (config.llmApiKey) {
      try {
        const llm = await runAgent(req.user, question, orderId);
        const fresh = await tools.get_order(req.user, orderId);
        if (llm.answer && llm.used.length && isGrounded(llm.answer, fresh, delay)) {
          answer = llm.answer;
          source = 'llm';
          toolCalls = llm.used;
        } else {
          req.log.warn({ orderId }, 'LLM answer failed the grounding check; using template');
        }
      } catch (err: any) {
        req.log.warn({ err: err.message }, 'LLM unavailable; using template');
      }
    }
    return {
      answer, order_id: orderId, status: facts.status, eta_minutes: facts.eta_minutes, eta_at: facts.eta_at,
      delay, source, tool_calls: toolCalls,
    };
  });
}
