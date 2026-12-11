import fs from "node:fs";
import { createDecipheriv } from "node:crypto";
import QRCode from "qrcode";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  AttachmentBuilder,
} from "discord.js";
import {
  salvarProduto,
  adicionarEstoque,
  buscarProduto,
  registrarPedido,
  processarAprovacao,
  concluirPedido,
  reabrirPedido,
} from "./db.js";

const config = JSON.parse(fs.readFileSync("./config.json", "utf8"));

function obterToken() {
  const chave = Buffer.from(process.env.DISCORD_TOKEN_KEY || "", "base64");
  const tokenCriptografado = config.tokenCriptografado;
  if (chave.length !== 32 || !tokenCriptografado) {
    throw new Error("Configure DISCORD_TOKEN_KEY (chave Base64 de 32 bytes) no ambiente da hospedagem.");
  }
  const decifrador = createDecipheriv("aes-256-gcm", chave, Buffer.from(tokenCriptografado.iv, "base64"));
  decifrador.setAuthTag(Buffer.from(tokenCriptografado.tag, "base64"));
  return Buffer.concat([
    decifrador.update(Buffer.from(tokenCriptografado.dados, "base64")),
    decifrador.final(),
  ]).toString("utf8");
}

function crc16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function campo(id, valor) {
  const v = String(valor);
  return `${id}${String(v.length).padStart(2, "0")}${v}`;
}

function gerarPayloadPix({ chave, nome, cidade, valor, txid = "LOJADISCORD" }) {
  const nomeLimpo = nome.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 25);
  const cidadeLimpa = cidade.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 15);
  const valorStr = Number(valor).toFixed(2);

  const gui = campo("00", "br.gov.bcb.pix");
  const chaveFmt = campo("01", chave);
  const merchantAccountInfo = campo("26", gui + chaveFmt);

  const txidFmt = campo("05", txid.slice(0, 25));
  const additionalData = campo("62", txidFmt);

  const semCrc =
    campo("00", "01") +
    campo("01", "12") +
    merchantAccountInfo +
    campo("52", "0000") +
    campo("53", "986") +
    campo("54", valorStr) +
    campo("58", "BR") +
    campo("59", nomeLimpo) +
    campo("60", cidadeLimpa) +
    additionalData +
    "6304";

  return semCrc + crc16(semCrc);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const commands = [
  new SlashCommandBuilder()
    .setName("addproduto")
    .setDescription("Adiciona ou atualiza um produto na loja")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("id").setDescription("ID curto sem espaços (ex: vip_mensal)").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("nome").setDescription("Nome do produto").setRequired(true)
    )
    .addNumberOption((opt) =>
      opt.setName("preco").setDescription("Preço em R$ (ex: 15.00)").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("descricao").setDescription("Descrição do produto").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("addestoque")
    .setDescription("Adiciona itens ao estoque de um produto")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("id").setDescription("ID do produto").setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("itens")
        .setDescription("Separe múltiplos itens por vírgula (ex: KEY1, KEY2)")
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("enviarvitrine")
    .setDescription("Envia o anúncio de venda de um produto no canal atual")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("id").setDescription("ID do produto").setRequired(true)
    ),
].map((cmd) => cmd.toJSON());

client.once("ready", async () => {
  console.log(`Bot conectado como ${client.user.tag}`);

  const rest = new REST({ version: "10" }).setToken(config.token);
  try {
    await rest.put(Routes.applicationCommands(config.clientId), { body: commands });
    console.log("Slash commands registrados com sucesso.");
  } catch (err) {
    console.error("Erro ao registrar comandos:", err);
  }
});

function montarEmbedVitrine(prod) {
  const qtd = prod.qtdEstoque;
  return new EmbedBuilder()
    .setTitle(`🛒 ${prod.nome}`)
    .setDescription(prod.descricao)
    .setColor(qtd > 0 ? 0x2ecc71 : 0xe74c3c)
    .addFields(
      { name: "💰 Preço", value: `R$ ${Number(prod.preco).toFixed(2)}`, inline: true },
      { name: "📦 Estoque", value: qtd > 0 ? `${qtd} disponível(is)` : "Esgotado", inline: true }
    )
    .setFooter({ text: `ID: ${prod.id} • Clique em Comprar para abrir ticket` });
}

client.on("interactionCreate", async (interaction) => {
  if (interaction.isChatInputCommand()) {
    const { commandName } = interaction;

    if (commandName === "addproduto") {
      const id = interaction.options.getString("id").trim().toLowerCase();
      const nome = interaction.options.getString("nome");
      const preco = interaction.options.getNumber("preco");
      const descricao = interaction.options.getString("descricao");

      if (!/^[a-z0-9_-]{1,40}$/.test(id) || !Number.isFinite(preco) || preco <= 0) {
        return interaction.reply({ content: "❌ Use um ID de até 40 caracteres (letras, números, _ ou -) e um preço maior que zero.", ephemeral: true });
      }

      salvarProduto({ id, nome, descricao, preco });

      return interaction.reply({
        content: `✅ Produto **${nome}** (\`${id}\`) salvo no banco por **R$ ${preco.toFixed(2)}**.`,
        ephemeral: true,
      });
    }

    if (commandName === "addestoque") {
      const id = interaction.options.getString("id").trim().toLowerCase();
      const rawItens = interaction.options.getString("itens");
      const novosItens = rawItens
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const totalAtual = adicionarEstoque(id, novosItens);
      if (totalAtual === null) {
        return interaction.reply({ content: "❌ Produto não encontrado no banco.", ephemeral: true });
      }

      return interaction.reply({
        content: `✅ Adicionados **${novosItens.length}** item(ns) ao estoque de \`${id}\`. Total atual: **${totalAtual}**.`,
        ephemeral: true,
      });
    }

    if (commandName === "enviarvitrine") {
      const id = interaction.options.getString("id").trim().toLowerCase();
      const prod = buscarProduto(id);

      if (!prod) {
        return interaction.reply({ content: "❌ Produto não encontrado no banco.", ephemeral: true });
      }

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`comprar_${id}`)
          .setLabel("Comprar / Abrir Ticket")
          .setStyle(ButtonStyle.Success)
          .setDisabled(prod.qtdEstoque === 0)
      );

      await interaction.channel.send({
        embeds: [montarEmbedVitrine(prod)],
        components: [row],
      });

      return interaction.reply({ content: "✅ Vitrine enviada!", ephemeral: true });
    }
  }

  if (interaction.isButton()) {
    const [acao, ...resto] = interaction.customId.split("_");
    const param = resto.join("_");

    if (acao === "comprar") {
      const produtoId = param;
      const prod = buscarProduto(produtoId);

      if (!prod || prod.qtdEstoque === 0) {
        return interaction.reply({
          content: "❌ Este produto está sem estoque no momento.",
          ephemeral: true,
        });
      }

      const existente = interaction.guild.channels.cache.find(
        (c) => c.topic?.startsWith(`comprador:${interaction.user.id}|produto:${produtoId}|`) && c.topic.includes("|status:aberto")
      );
      if (existente) {
        return interaction.reply({
          content: `⚠️ Você já tem um ticket aberto para este produto: ${existente}`,
          ephemeral: true,
        });
      }

      const canalTicket = await interaction.guild.channels.create({
        name: `compra-${interaction.user.username}`.slice(0, 95),
        type: ChannelType.GuildText,
        parent: config.categoriaTicketsId || null,
        topic: `comprador:${interaction.user.id}|produto:${produtoId}|status:aberto`,
        permissionOverwrites: [
          {
            id: interaction.guild.roles.everyone,
            deny: [PermissionFlagsBits.ViewChannel],
          },
          {
            id: interaction.user.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
            ],
          },
          {
            id: config.cargoStaffId,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.ManageChannels,
            ],
          },
        ],
      });
      registrarPedido(canalTicket.id, interaction.user.id, produtoId);

      const payloadPix = gerarPayloadPix({
        chave: config.pixChave,
        nome: config.pixNome,
        cidade: config.pixCidade,
        valor: prod.preco,
        txid: `TK${Date.now().toString().slice(-10)}`,
      });

      const qrBuffer = await QRCode.toBuffer(payloadPix, { width: 320, margin: 2 });
      const qrAttachment = new AttachmentBuilder(qrBuffer, { name: "qrcode-pix.png" });

      const embedTicket = new EmbedBuilder()
        .setTitle(`🎫 Ticket de Compra — ${prod.nome}`)
        .setDescription(
          `Olá ${interaction.user}! Aqui estão os detalhes do seu pedido e do pagamento via **Pix**:\n\n` +
            `**Produto:** ${prod.nome}\n` +
            `**Valor:** R$ ${Number(prod.preco).toFixed(2)}\n` +
            `**Chave Pix:** \`${config.pixChave}\`\n\n` +
            `**Pix Copia e Cola:**\n\`\`\`${payloadPix}\`\`\``
        )
        .setImage("attachment://qrcode-pix.png")
        .setColor(0x3498db)
        .setFooter({ text: "Após pagar, envie o comprovante e aguarde a aprovação da Staff." });

      const linhaAcoes = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`assumir_${interaction.user.id}_${produtoId}`)
          .setLabel("Assumir Ticket")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`chamar_${interaction.user.id}`)
          .setLabel("Chamar Staff")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`aprovar_${interaction.user.id}_${produtoId}`)
          .setLabel("Aprovar Pagamento")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`fechar_${interaction.user.id}_${produtoId}`)
          .setLabel("Fechar Ticket")
          .setStyle(ButtonStyle.Danger)
      );

      await canalTicket.send({
        content: `${interaction.user} <@&${config.cargoStaffId}>`,
        embeds: [embedTicket],
        files: [qrAttachment],
        components: [linhaAcoes],
      });

      return interaction.reply({
        content: `✅ Ticket criado em ${canalTicket}!`,
        ephemeral: true,
      });
    }

    if (acao === "assumir") {
      if (!interaction.member.roles.cache.has(config.cargoStaffId)) {
        return interaction.reply({
          content: "❌ Apenas a Staff pode assumir tickets.",
          ephemeral: true,
        });
      }

      await interaction.channel.setTopic(`${interaction.channel.topic || ""}|staff:${interaction.user.id}`);
      return interaction.reply({
        content: `🛡️ Ticket assumido por ${interaction.user}.`,
      });
    }

    if (acao === "chamar") {
      return interaction.reply({
        content: `🔔 ${interaction.user} chamou a equipe <@&${config.cargoStaffId}> para este ticket!`,
      });
    }

    if (acao === "aprovar") {
      if (!interaction.member.roles.cache.has(config.cargoStaffId)) {
        return interaction.reply({
          content: "❌ Apenas a Staff pode aprovar pagamentos.",
          ephemeral: true,
        });
      }

      await interaction.deferReply({ ephemeral: true });

      const [compradorId, ...prodParts] = param.split("_");
      const produtoId = prodParts.join("_");

      const resultado = processarAprovacao(interaction.channelId, compradorId, produtoId);
      if (resultado.erro) {
        return interaction.editReply({
          content: resultado.erro === "pedido_ja_processado"
            ? "⚠️ Este pedido já foi aprovado ou está sendo processado."
            : resultado.erro === "pedido_invalido"
              ? "❌ Este botão não corresponde a um pedido deste ticket."
              : "❌ Sem estoque disponível ou produto inexistente para concluir a entrega.",
        });
      }

      const comprador = await client.users.fetch(compradorId).catch(() => null);
      if (!comprador) {
        reabrirPedido(interaction.channelId);
        return interaction.editReply({
          content: "❌ Não foi possível encontrar o comprador. O item retornou ao estoque.",
        });
      }

      try {
        const embedEntrega = new EmbedBuilder()
          .setTitle(`📦 Seu Produto Chegou — ${resultado.produto.nome}`)
          .setDescription(
            `Obrigado pela compra em **${interaction.guild.name}**!\n\n` +
              `**Produto:** ${resultado.produto.nome}\n` +
              `**Conteúdo / Chave:**\n\`\`\`${resultado.itemEntregue}\`\`\``
          )
          .setColor(0x2ecc71);

        await comprador.send({ embeds: [embedEntrega] });
      } catch {
        reabrirPedido(interaction.channelId);
        return interaction.editReply({
          content: `⚠️ A DM de ${comprador} está bloqueada. O item retornou ao estoque — peça para o cliente abrir a DM e tente aprovar novamente.`,
        });
      }

      concluirPedido(interaction.channelId);

      return interaction.editReply({
        content: `✅ Pagamento aprovado por ${interaction.user}! O item de **${resultado.produto.nome}** foi enviado na DM de ${comprador}. Restam **${resultado.restante}** em estoque.`,
      });
    }

    if (acao === "fechar") {
      const temPermissao =
        interaction.member.roles.cache.has(config.cargoStaffId) ||
        interaction.channel.topic?.includes(`comprador:${interaction.user.id}`);

      if (!temPermissao) {
        return interaction.reply({
          content: "❌ Você não tem permissão para fechar este ticket.",
          ephemeral: true,
        });
      }

      await interaction.reply({ content: "🔒 Salvando logs e fechando o ticket em 3 segundos..." });

      const mensagens = await interaction.channel.messages.fetch({ limit: 100 });
      const ordenadas = [...mensagens.values()].reverse();

      const linhasLog = ordenadas.map((m) => {
        const data = new Date(m.createdTimestamp).toLocaleString("pt-BR");
        const texto =
          m.content || (m.embeds.length ? `[Embed: ${m.embeds[0].title || "sem título"}]` : "[Anexo]");
        return `[${data}] ${m.author.tag} (${m.author.id}): ${texto}`;
      });

      const logBuffer = Buffer.from(linhasLog.join("\n"), "utf8");
      const arquivoLog = new AttachmentBuilder(logBuffer, {
        name: `log-${interaction.channel.name}.txt`,
      });

      const canalLogs = interaction.guild.channels.cache.get(config.canalLogsId);
      if (canalLogs) {
        const embedLog = new EmbedBuilder()
          .setTitle("📄 Log de Ticket Fechado")
          .addFields(
            { name: "Canal", value: `#${interaction.channel.name}`, inline: true },
            { name: "Fechado por", value: `${interaction.user.tag}`, inline: true },
            { name: "Tópico", value: interaction.channel.topic || "Sem tópico", inline: false }
          )
          .setColor(0xe67e22)
          .setTimestamp();

        await canalLogs.send({ embeds: [embedLog], files: [arquivoLog] });
      }

      setTimeout(() => {
        interaction.channel.delete().catch(() => {});
      }, 3000);
    }
  }
});

client.login(obterToken());
