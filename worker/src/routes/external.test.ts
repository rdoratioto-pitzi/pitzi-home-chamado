// Rotas externas do bot de chamados (X-API-Key). O foco aqui é o contrato novo:
// quem pede é identificado por e-mail, e nada é criado em nome da integração.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const storage = {
  getUserByEmail: vi.fn(),
  getSupportGroups: vi.fn().mockResolvedValue([]),
};

const createTicketFor = vi.fn();
const listArticles = vi.fn();
const getRequestObjectTree = vi.fn().mockResolvedValue([]);

vi.mock("../lib/storage", () => ({ getStorage: () => storage }));
vi.mock("../lib/mailer", () => ({ mailContext: () => ({}) }));
vi.mock("../lib/create-ticket", () => ({ createTicketFor: (...a: unknown[]) => createTicketFor(...a) }));
vi.mock("../../../server/services/knowledge.service", () => ({
  listArticles: (...a: unknown[]) => listArticles(...a),
}));
vi.mock("../../../server/services/ticket-fields.service", () => ({
  getRequestObjectTree: (...a: unknown[]) => getRequestObjectTree(...a),
}));

const { external } = await import("./external");

const PESSOA = {
  id: "u1", name: "Fernanda", email: "fernanda@pitzi.com.br",
  status: "active", tenantId: null, isAdmin: false,
};

function app() {
  const a = new Hono<any>();
  a.use("*", async (c, next) => { c.set("db", {}); await next(); });
  a.route("/", external);
  return a;
}

const post = (path: string, body: unknown) =>
  app().request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const CHAMADO = {
  solicitanteEmail: "fernanda@pitzi.com.br",
  title: "Não consigo entrar no Omie",
  description: "Dá erro de senha desde hoje de manhã",
  category: "ti",
};

beforeEach(() => {
  vi.clearAllMocks();
  storage.getSupportGroups.mockResolvedValue([]);
  getRequestObjectTree.mockResolvedValue([]);
});

describe("POST /api/external/chamados", () => {
  it("recusa corpo sem os campos obrigatórios", async () => {
    const res = await post("/api/external/chamados", { title: "oi" });
    expect(res.status).toBe(400);
    expect((await res.json()).details).toBeTruthy();
    expect(createTicketFor).not.toHaveBeenCalled();
  });

  it("recusa e-mail que não é de ninguém", async () => {
    storage.getUserByEmail.mockResolvedValue(undefined);
    const res = await post("/api/external/chamados", CHAMADO);
    expect(res.status).toBe(404);
    expect(createTicketFor).not.toHaveBeenCalled();
  });

  it("recusa pessoa desativada: chamado órfão não tem a quem voltar", async () => {
    storage.getUserByEmail.mockResolvedValue({ ...PESSOA, status: "inactive" });
    const res = await post("/api/external/chamados", CHAMADO);
    expect(res.status).toBe(404);
    expect(createTicketFor).not.toHaveBeenCalled();
  });

  it("abre o chamado no nome da pessoa, não da integração", async () => {
    storage.getUserByEmail.mockResolvedValue(PESSOA);
    createTicketFor.mockResolvedValue({
      ok: true,
      ticket: { id: "t1", code: "CHM-042", title: CHAMADO.title, status: "open", category: "ti", priority: "medium", createdAt: new Date("2026-12-08T10:00:00Z") },
    });

    const res = await post("/api/external/chamados", { ...CHAMADO, origem: "bot do n8n" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ code: "CHM-042", solicitante: { email: PESSOA.email } });

    const [, , creator, corpo] = createTicketFor.mock.calls[0];
    expect(creator).toEqual({ userId: "u1", isAdmin: false, tenantId: null });
    expect(corpo.description).toContain("bot do n8n"); // a origem fica registrada no chamado
    expect(corpo).not.toHaveProperty("solicitanteEmail"); // e-mail não vaza para o corpo do ticket
  });

  it("devolve o erro de negócio como veio (grupo inválido, campo obrigatório)", async () => {
    storage.getUserByEmail.mockResolvedValue(PESSOA);
    createTicketFor.mockResolvedValue({ ok: false, status: 400, error: "Grupo de atendimento é obrigatório e deve ser válido" });
    const res = await post("/api/external/chamados", CHAMADO);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Grupo de atendimento/);
  });
});

describe("GET /api/external/base-conhecimento", () => {
  it("exige o e-mail de quem pergunta", async () => {
    const res = await app().request("/api/external/base-conhecimento?q=omie");
    expect(res.status).toBe(400);
    expect(listArticles).not.toHaveBeenCalled();
  });

  it("busca só o que já está publicado e visível para aquela pessoa", async () => {
    storage.getUserByEmail.mockResolvedValue(PESSOA);
    listArticles.mockResolvedValue({
      items: [{ id: "a1", title: "Como recuperar a senha do Omie", summary: "Passo a passo", groupKey: "ti", content: "<p>...</p>", updatedAt: new Date() }],
    });

    const res = await app().request("/api/external/base-conhecimento?email=fernanda@pitzi.com.br&q=omie");
    expect(res.status).toBe(200);
    expect((await res.json()).artigos).toHaveLength(1);

    const [, actor, query] = listArticles.mock.calls[0];
    expect(actor).toEqual({ userId: "u1", isAdmin: false, tenantId: null });
    expect(query.suggest).toBe(true); // rascunho da equipe não sai para fora
  });

  it("limita o tamanho da resposta mesmo se pedirem muito", async () => {
    storage.getUserByEmail.mockResolvedValue(PESSOA);
    listArticles.mockResolvedValue({ items: [] });
    await app().request("/api/external/base-conhecimento?email=fernanda@pitzi.com.br&limite=500");
    expect(listArticles.mock.calls[0][2].limit).toBe(20);
  });
});

describe("GET /api/external/opcoes", () => {
  it("entrega grupos e árvore numa chamada só", async () => {
    storage.getUserByEmail.mockResolvedValue(PESSOA);
    storage.getSupportGroups.mockResolvedValue([{ key: "ti", name: "TI" }]);
    getRequestObjectTree.mockResolvedValue([{ label: "Acesso", actions: [] }]);

    const res = await app().request("/api/external/opcoes?email=fernanda@pitzi.com.br");
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.grupos).toEqual([{ chave: "ti", nome: "TI" }]);
    expect(body.objetos).toHaveLength(1);
    expect(body.prioridades).toContain("medium");
    expect(body.solicitante).toEqual({ nome: "Fernanda", email: PESSOA.email });
  });

  it("funciona sem e-mail, para montar formulário em branco", async () => {
    const res = await app().request("/api/external/opcoes");
    expect(res.status).toBe(200);
    expect((await res.json()).solicitante).toBeNull();
    expect(storage.getSupportGroups).toHaveBeenCalledWith(null);
  });
});
