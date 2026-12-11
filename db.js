import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("./loja.sqlite");

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS produtos (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    descricao TEXT NOT NULL,
    preco REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS estoque_itens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    produto_id TEXT NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
    conteudo TEXT NOT NULL,
    criado_em TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS pedidos (
    canal_id TEXT PRIMARY KEY,
    comprador_id TEXT NOT NULL,
    produto_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'aberto',
    item_reservado TEXT
  );
`);

export function salvarProduto({ id, nome, descricao, preco }) {
  db.prepare(`
    INSERT INTO produtos (id, nome, descricao, preco)
    VALUES (@id, @nome, @descricao, @preco)
    ON CONFLICT(id) DO UPDATE SET
      nome = excluded.nome,
      descricao = excluded.descricao,
      preco = excluded.preco
  `).run({ "@id": id, "@nome": nome, "@descricao": descricao, "@preco": preco });
}

export function adicionarEstoque(produtoId, itens) {
  const produtoExiste = db.prepare("SELECT id FROM produtos WHERE id = ?").get(produtoId);
  if (!produtoExiste) return null;

  const insert = db.prepare("INSERT INTO estoque_itens (produto_id, conteudo) VALUES (?, ?)");

  db.exec("BEGIN");
  try {
    for (const item of itens) {
      insert.run(produtoId, item);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return contarEstoque(produtoId);
}

export function buscarProduto(produtoId) {
  const prod = db.prepare("SELECT id, nome, descricao, preco FROM produtos WHERE id = ?").get(produtoId);
  if (!prod) return null;

  return {
    ...prod,
    qtdEstoque: contarEstoque(produtoId),
  };
}

export function contarEstoque(produtoId) {
  const row = db
    .prepare("SELECT COUNT(*) AS total FROM estoque_itens WHERE produto_id = ?")
    .get(produtoId);
  return row ? Number(row.total) : 0;
}

export function consumirItemEstoque(produtoId) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const prod = db
      .prepare("SELECT id, nome, descricao, preco FROM produtos WHERE id = ?")
      .get(produtoId);

    if (!prod) {
      db.exec("ROLLBACK");
      return { erro: "nao_encontrado" };
    }

    const item = db
      .prepare("SELECT id, conteudo FROM estoque_itens WHERE produto_id = ? ORDER BY id ASC LIMIT 1")
      .get(produtoId);

    if (!item) {
      db.exec("ROLLBACK");
      return { erro: "sem_estoque" };
    }

    db.prepare("DELETE FROM estoque_itens WHERE id = ?").run(item.id);
    db.exec("COMMIT");

    const restante = contarEstoque(produtoId);
    return {
      produto: prod,
      itemEntregue: item.conteudo,
      restante,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function devolverItemEstoque(produtoId, conteudo) {
  db.prepare("INSERT INTO estoque_itens (produto_id, conteudo) VALUES (?, ?)").run(produtoId, conteudo);
}

export function registrarPedido(canalId, compradorId, produtoId) {
  db.prepare(`INSERT INTO pedidos (canal_id, comprador_id, produto_id, status)
    VALUES (?, ?, ?, 'aberto')`).run(canalId, compradorId, produtoId);
}

export function processarAprovacao(canalId, compradorId, produtoId) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const pedido = db.prepare("SELECT * FROM pedidos WHERE canal_id = ?").get(canalId);
    if (!pedido || pedido.comprador_id !== compradorId || pedido.produto_id !== produtoId) {
      db.exec("ROLLBACK");
      return { erro: "pedido_invalido" };
    }
    if (pedido.status !== "aberto") {
      db.exec("ROLLBACK");
      return { erro: "pedido_ja_processado" };
    }

    const produto = db.prepare("SELECT id, nome, descricao, preco FROM produtos WHERE id = ?").get(produtoId);
    if (!produto) {
      db.exec("ROLLBACK");
      return { erro: "produto_nao_encontrado" };
    }
    const item = db.prepare("SELECT id, conteudo FROM estoque_itens WHERE produto_id = ? ORDER BY id ASC LIMIT 1").get(produtoId);
    if (!item) {
      db.exec("ROLLBACK");
      return { erro: "sem_estoque" };
    }

    db.prepare("DELETE FROM estoque_itens WHERE id = ?").run(item.id);
    db.prepare("UPDATE pedidos SET status = 'processando', item_reservado = ? WHERE canal_id = ?")
      .run(item.conteudo, canalId);
    db.exec("COMMIT");
    return { produto, itemEntregue: item.conteudo, restante: contarEstoque(produtoId) };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function concluirPedido(canalId) {
  db.prepare("UPDATE pedidos SET status = 'entregue', item_reservado = NULL WHERE canal_id = ? AND status = 'processando'")
    .run(canalId);
}

export function reabrirPedido(canalId) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const pedido = db.prepare("SELECT produto_id, item_reservado FROM pedidos WHERE canal_id = ? AND status = 'processando'")
      .get(canalId);
    if (pedido?.item_reservado !== null && pedido?.item_reservado !== undefined) {
      db.prepare("INSERT INTO estoque_itens (produto_id, conteudo) VALUES (?, ?)")
        .run(pedido.produto_id, pedido.item_reservado);
      db.prepare("UPDATE pedidos SET status = 'aberto', item_reservado = NULL WHERE canal_id = ?")
        .run(canalId);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
