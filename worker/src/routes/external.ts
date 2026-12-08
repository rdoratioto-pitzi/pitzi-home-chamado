import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index";
import { tickets, users } from "../../../shared/schema";
import { eq, and, gte, lte, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { TICKET_STATUSES, TICKET_TYPES } from "../../../shared/ticket-options";
import { IMPACT_OPTIONS } from "../../../shared/automations";
import { getStorage, type IStorage } from "../lib/storage";
import { createTicketFor } from "../lib/create-ticket";
import { mailContext } from "../lib/mailer";
import { listArticles } from "../../../server/services/knowledge.service";
import { getRequestObjectTree } from "../../../server/services/ticket-fields.service";

const external = new Hono<AppEnv>();

const VALID_STATUSES = TICKET_STATUSES.map((s) => s.value) as [string, ...string[]];

const querySchema = z.object({
  status: z.string().optional(),
  from: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
  to: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

external.get("/api/external/chamados", async (c) => {
  const db = c.get("db");

  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json(
      { error: "Parâmetros inválidos", details: parsed.error.flatten().fieldErrors },
      400,
    );
  }

  const { status, from, to, limit, offset } = parsed.data;

  // Validate status values
  const statusList: string[] = [];
  if (status) {
    for (const s of status.split(",")) {
      const trimmed = s.trim();
      if (!VALID_STATUSES.includes(trimmed as typeof VALID_STATUSES[number])) {
        return c.json(
          { error: `Status inválido: "${trimmed}". Valores aceitos: ${VALID_STATUSES.join(", ")}` },
          400,
        );
      }
      statusList.push(trimmed);
    }
  }

  // Default date range: last 30 days
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const fromDate = from ? new Date(from) : defaultFrom;
  const toDate = to ? new Date(to) : now;

  const conditions: SQL[] = [
    gte(tickets.createdAt, fromDate),
    lte(tickets.createdAt, toDate),
  ];

  if (statusList.length > 0) {
    conditions.push(inArray(tickets.status, statusList));
  }

  const requester = alias(users, "requester");
  const assignee = alias(users, "assignee");

  const [countResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(...conditions));

  const data = await db
    .select({
      id: tickets.id,
      code: tickets.code,
      title: tickets.title,
      category: tickets.category,
      type: tickets.type,
      applicationKey: tickets.applicationKey,
      priority: tickets.priority,
      impact: tickets.impact,
      status: tickets.status,
      requesterName: requester.name,
      assigneeName: assignee.name,
      createdAt: tickets.createdAt,
      dueDate: tickets.dueDate,
      dataAbertura: tickets.dataAbertura,
      dataResolucao: tickets.dataResolucao,
    })
    .from(tickets)
    .leftJoin(requester, eq(tickets.requesterId, requester.id))
    .leftJoin(assignee, eq(tickets.assigneeId, assignee.id))
    .where(and(...conditions))
    .orderBy(tickets.createdAt)
    .limit(limit)
    .offset(offset);

  return c.json({
    data,
    meta: {
      total: countResult.count,
      limit,
      offset,
    },
  });
});

// ---------------------------------------------------------------------------
// Abertura de chamado por integração externa (bot do n8n, formulário, chatbot).
// Protegidas pela mesma X-API-Key do GET acima — ver API_KEY_ROUTES em
// worker/src/middleware/auth.ts.
//
// Regra de identidade: a integração NÃO vira dona do chamado. Ela informa o
// e-mail de quem pediu e o chamado nasce no nome dessa pessoa, que recebe os
// e-mails, enxerga em "meus chamados" e responde por ele. Pedido sem e-mail de
// uma pessoa ativa é recusado de propósito: chamado órfão não tem a quem voltar.
//
// Nada aqui reimplementa regra de negócio: a criação passa por createTicketFor,
// o mesmo caminho da tela, então responsável automático, SLA, campos
// personalizados obrigatórios, automações de abertura e e-mails continuam valendo.

/** Pessoa ativa por e-mail, ou null. O e-mail vem de fora: trate como palpite. */
async function pessoaPorEmail(storage: IStorage, email: string) {
  const pessoa = await storage.getUserByEmail(email.trim());
  if (!pessoa || pessoa.status !== "active") return null;
  return pessoa;
}

const PRIORIDADES = ["low", "medium", "high", "critical"] as const;
const IMPACTOS = ["baixo", "medio", "alto", "critico"] as const;

// GET /api/external/opcoes?email=
// Tudo que um formulário precisa para montar as escolhas válidas numa chamada só.
// O e-mail é opcional e serve para trazer os grupos do tenant certo.
external.get("/api/external/opcoes", async (c) => {
  const storage = getStorage(c.get("db"));
  const email = c.req.query("email");
  const pessoa = email ? await pessoaPorEmail(storage, email) : null;

  const [grupos, objetos] = await Promise.all([
    storage.getSupportGroups(pessoa?.tenantId ?? null),
    getRequestObjectTree(storage),
  ]);

  return c.json({
    solicitante: pessoa ? { nome: pessoa.name, email: pessoa.email } : null,
    grupos: grupos.map((g) => ({ chave: g.key, nome: g.name })),
    objetos,
    tipos: TICKET_TYPES,
    prioridades: PRIORIDADES,
    impactos: IMPACT_OPTIONS,
  });
});

// GET /api/external/base-conhecimento?email=&q=&grupo=&limite=
// Só artigos publicados, e só os que aquela pessoa poderia ver na tela.
// Serve para o bot tentar resolver antes de abrir chamado.
external.get("/api/external/base-conhecimento", async (c) => {
  const storage = getStorage(c.get("db"));
  const email = c.req.query("email");
  if (!email) return c.json({ error: "Informe o e-mail de quem está perguntando" }, 400);

  const pessoa = await pessoaPorEmail(storage, email);
  if (!pessoa) return c.json({ error: `Nenhum usuário ativo com o e-mail "${email}"` }, 404);

  const limite = Number(c.req.query("limite"));
  const { items } = await listArticles(
    storage,
    { userId: pessoa.id, isAdmin: pessoa.isAdmin === true, tenantId: pessoa.tenantId ?? null },
    {
      q: c.req.query("q"),
      group: c.req.query("grupo"),
      suggest: true, // publishedOnly: rascunho da equipe não vaza para fora
      limit: Number.isFinite(limite) && limite > 0 ? Math.min(limite, 20) : 5,
    },
  );

  return c.json({
    artigos: items.map((a) => ({
      id: a.id,
      titulo: a.title,
      resumo: a.summary ?? null,
      grupo: a.groupKey ?? null,
      conteudo: a.content,
      atualizadoEm: a.updatedAt,
    })),
  });
});

const criarChamadoSchema = z.object({
  solicitanteEmail: z.string().email(),
  title: z.string().trim().min(3, "Título muito curto"),
  description: z.string().trim().min(3, "Descrição muito curta"),
  category: z.string().trim().min(1, "Grupo de atendimento é obrigatório"),
  type: z.string().trim().optional(),
  priority: z.enum(PRIORIDADES).optional(),
  impact: z.enum(IMPACTOS).optional(),
  requestObject: z.string().trim().optional(),
  requestAction: z.string().trim().optional(),
  requestDetail: z.string().trim().optional(),
  applicationKey: z.string().trim().optional(),
  customFields: z.record(z.unknown()).optional(),
  origem: z.string().trim().max(60).optional(), // de onde veio, só para a descrição
});

// POST /api/external/chamados
external.post("/api/external/chamados", async (c) => {
  const storage = getStorage(c.get("db"));

  const corpo = await c.req.json().catch(() => null);
  const parsed = criarChamadoSchema.safeParse(corpo);
  if (!parsed.success) {
    return c.json(
      { error: "Dados inválidos", details: parsed.error.flatten().fieldErrors },
      400,
    );
  }

  const { solicitanteEmail, origem, ...dados } = parsed.data;
  const pessoa = await pessoaPorEmail(storage, solicitanteEmail);
  if (!pessoa) {
    return c.json(
      { error: `Nenhum usuário ativo com o e-mail "${solicitanteEmail}"` },
      404,
    );
  }

  const descricao = origem
    ? `${dados.description}\n\n<p><em>Aberto por ${origem}.</em></p>`
    : dados.description;

  const result = await createTicketFor(
    storage,
    mailContext(c),
    { userId: pessoa.id, isAdmin: false, tenantId: pessoa.tenantId ?? null },
    { ...dados, description: descricao },
  );
  if (!result.ok) return c.json({ error: result.error }, result.status);

  const t = result.ticket;
  return c.json(
    {
      id: t.id,
      code: t.code,
      title: t.title,
      status: t.status,
      category: t.category,
      priority: t.priority,
      createdAt: t.createdAt,
      solicitante: { nome: pessoa.name, email: pessoa.email },
    },
    201,
  );
});

export { external };
