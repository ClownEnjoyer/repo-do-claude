// ==UserScript==
// @name         AliExpress: Preço Total
// @namespace    https://github.com/ClownEnjoyer/repo-do-claude
// @version      1.0.1
// @description  Mostra produto + frete + impostos na busca e na página do produto.
// @match        https://*.aliexpress.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      economia.awesomeapi.com.br
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/ClownEnjoyer/repo-do-claude/main/aliexpress-total.user.js
// @downloadURL  https://raw.githubusercontent.com/ClownEnjoyer/repo-do-claude/main/aliexpress-total.user.js
// ==/UserScript==
// Regras de imposto (conferidas em 26/12/2026). Se a lei mudar, ajuste aqui.
const UFS_20 = ['AC','AL','BA','CE','MG','PB','PI','RN','RR','SE']; // ICMS de remessa: 20%; demais: 17%
const PADRAO = { uf: 'RJ', icms: '', cbs: 10.5, cambio: '', inclui: false };

function icmsDe(cfg) {
  return cfg.icms !== '' && cfg.icms != null ? Number(cfg.icms) / 100 : (UFS_20.includes(cfg.uf) ? 0.20 : 0.17);
}

// Valores em reais. Limite de US$ 50 considera produto + frete.
function calcular({ produto, frete = 0, cambio, cfg, data = new Date(), nacional = false, impostoSite = null }) {
  const base = produto + frete;
  if (nacional || cfg.inclui) return { base, ii: 0, icms: 0, cbs: 0, imposto: 0, total: base, fonte: 'incluso' };
  if (impostoSite != null) return { base, imposto: impostoSite, total: base + impostoSite, fonte: 'site' };
  const usd = base / cambio;
  const ii = usd <= 50 ? 0 : Math.max(0, usd * 0.60 - 30) * cambio;
  const aliq = icmsDe(cfg);
  const comIcms = (base + ii) / (1 - aliq); // ICMS "por dentro"
  // CBS/IBS a partir de 2027: aproximação (acréscimo sobre o total com ICMS)
  const cbs = data >= new Date(2027, 0, 1) ? comIcms * Number(cfg.cbs) / 100 : 0;
  const total = comIcms + cbs;
  return { base, ii, icms: comIcms - base - ii, cbs, imposto: total - base, total, usd, fonte: 'calculado' };
}

function lerValor(texto) {
  const m = String(texto).match(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?/);
  return m ? Number(m[1].replace(/\./g, '') + '.' + (m[2] || '0')) : null;
}

const brl = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });


const chrome = {
  storage: {
    local: { get: async padrao => Object.fromEntries(Object.entries(padrao).map(([k, v]) => [k, GM_getValue(k, v)])) },
    onChanged: { addListener() {} }
  },
  runtime: {
    sendMessage: () => new Promise(ok => {
      const cache = GM_getValue('cache', null);
      if (cache && Date.now() - cache.quando < 6 * 3600e3) return ok(cache);
      const falhou = () => ok(cache);
      GM_xmlhttpRequest({
        url: 'https://economia.awesomeapi.com.br/json/last/USD-BRL', timeout: 8000, onerror: falhou, ontimeout: falhou,
        onload: r => {
          try {
            const valor = Number(JSON.parse(r.responseText).USDBRL.bid);
            if (!(valor > 0)) return falhou();
            const novo = { valor, quando: Date.now() };
            GM_setValue('cache', novo);
            ok(novo);
          } catch { falhou(); }
        }
      });
    })
  }
};

const perguntar = (chave, texto) => {
  const v = prompt(texto, GM_getValue(chave, PADRAO[chave]));
  if (v == null) return;
  GM_setValue(chave, v.trim().replace(',', '.').toUpperCase());
  location.reload();
};
GM_registerMenuCommand('Dólar (vazio = automático)', () => perguntar('cambio', 'Dólar em R$:'));
GM_registerMenuCommand('Estado (UF)', () => perguntar('uf', 'Sigla do estado:'));

(() => {
  const SO_PRECO = /^R\$(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/;
  const NACIONAL = /(enviad[oa]|envio|envia)\s*(do|de)\s*brasil|produto\s+já\s+(está\s+)?no\s+brasil/i;
  const SELO_BR = /^(frete gr[áa]tis\s*[·•|-]?\s*)?do brasil$/i;
  const temSelo = raiz => [...raiz.querySelectorAll('div,span,strong,b')].some(e => SELO_BR.test(e.textContent.trim()))
    || !!raiz.querySelector('img[alt="Do Brasil" i], img[title="Do Brasil" i]');

  // Coluna do botão de compra: o "Do Brasil" dos itens similares não conta
  function blocoDeCompra() {
    const botao = [...document.querySelectorAll('button,[role="button"],div,span')]
      .find(e => /^(comprar( agora)?|adicionar ao carrinho)$/i.test(e.textContent.trim()) && !e.closest('a[href*="/item/"]'));
    for (let n = botao?.parentElement; n && n !== document.body; n = n.parentElement)
      if (/frete|envio|entrega/i.test(n.textContent)) return n;
    return null;
  }
  let cfg = { ...PADRAO }, cambio = null, cambioOk = false, timer;
  let manual = { url: '', frete: '', qtd: 1 };

  const nosso = el => el.closest('.aet-tag, #aet-painel');
  const riscado = el => {
    for (let n = el, i = 0; n && i < 4; i++, n = n.parentElement)
      if (/^(DEL|S|STRIKE)$/.test(n.tagName) || getComputedStyle(n).textDecorationLine.includes('line-through')) return true;
    return false;
  };
  // O preço costuma vir quebrado em vários <span>: compara o texto sem espaços.
  function precoPrincipal(raiz, ignorar) {
    let melhor = null, tam = 0;
    for (const el of raiz.querySelectorAll('div,span,strong,b,p')) {
      const t = el.textContent;
      if (t.length > 24 || !SO_PRECO.test(t.replace(/\s/g, ''))) continue;
      if (nosso(el) || (ignorar && el.closest(ignorar)) || !el.getClientRects().length || riscado(el)) continue;
      const fontes = [el, ...el.querySelectorAll('*')].map(e => parseFloat(getComputedStyle(e).fontSize) || 0);
      const f = Math.max(...fontes);
      if (f > tam) { tam = f; melhor = el; }
    }
    return melhor ? { el: melhor, valor: lerValor(melhor.textContent.replace(/\s/g, '')) } : null;
  }

  // null = não deu para saber
  function freteDe(texto) {
    const t = texto.replace(/\s+/g, ' ');
    const pago = t.match(/(?:frete|envio|entrega)\s*(?:de|por|:)?\s*\+?\s*(R\$\s*[\d.]+(?:,\d{1,2})?)/i)
      || t.match(/\+\s*(R\$\s*[\d.]+(?:,\d{1,2})?)\s*(?:de )?(?:frete|envio)/i);
    // "Frete grátis acima de R$ X" é condicional, não conta
    const condicional = /(frete|envio)\s*gr[áa]tis\s*(em|para|nas|a partir|acima|nos)/i.test(t);
    if (pago) return lerValor(pago[1]);
    if (!condicional && /(frete|envio|entrega)\s*gr[áa]tis/i.test(t)) return 0;
    return null;
  }

  function etiquetarCards() {
    for (const a of document.querySelectorAll('a[href*="/item/"]')) {
      const id = (a.href.match(/\/item\/(\d+)/) || [])[1];
      if (!id) continue;
      // sobe enquanto o bloco só tiver links para o mesmo item
      let card = a;
      while (card.parentElement && card.parentElement !== document.body &&
             [...card.parentElement.querySelectorAll('a[href*="/item/"]')].every(x => x.href.includes(id)) &&
             card.parentElement.textContent.length < 600) card = card.parentElement;
      const preco = precoPrincipal(card);
      if (!preco) continue;
      const frete = freteDe(card.textContent);
      const r = calcular({ produto: preco.valor, frete: frete ?? 0, cambio, cfg, nacional: NACIONAL.test(card.textContent) || temSelo(card) });
      const chave = [r.total.toFixed(2), frete, cambioOk].join('|');
      let tag = card.querySelector('.aet-tag');
      if (tag && tag.dataset.chave === chave) continue;
      if (!tag) {
        tag = document.createElement('div');
        tag.className = 'aet-tag';
        tag.style.cssText = 'display:block;margin:4px 0;padding:4px 8px;border-radius:6px;background:#0b6b3a;color:#fff;font:600 12px/1.4 sans-serif;text-align:left';
        preco.el.insertAdjacentElement('afterend', tag);
      }
      tag.dataset.chave = chave;
      tag.textContent = `Total ≈ ${brl(r.total)}${frete == null ? ' + frete?' : ''} · imposto ${brl(r.imposto)}${cambioOk ? '' : ' (dólar estimado)'}`;
    }
  }

  function painel() {
    let box = document.getElementById('aet-painel');
    if (!/\/item\/\d+/.test(location.pathname)) return box?.remove();
    if (manual.url !== location.pathname) { manual = { url: location.pathname, frete: '', qtd: 1 }; box?.remove(); box = null; }
    const preco = precoPrincipal(document.body, 'a[href*="/item/"]');
    if (!preco) return box?.remove();

    // Linhas curtas fora das recomendações
    const linhas = [...document.querySelectorAll('div,span,p,strong')]
      .filter(e => !nosso(e) && !e.closest('a[href*="/item/"]') && !e.querySelector('a[href*="/item/"], .aet-tag') && e.textContent.length < 140 && e.getClientRects().length)
      .map(e => e.textContent.replace(/\s+/g, ' ').trim());
    
    const inclusos = linhas.some(l => /impostos? (já )?(inclus|incluíd)/i.test(l));

    const bloco = blocoDeCompra();
    const doBloco = bloco ? [...bloco.querySelectorAll('div,span,p,strong')].map(e => e.textContent.length < 140 ? freteDe(e.textContent) : null).filter(v => v != null) : [];
    const fretes = doBloco.length ? doBloco : linhas.map(freteDe).filter(v => v != null);
    const freteLido = fretes.find(v => v > 0) ?? fretes[0] ?? null;
    const doBrasil = linhas.some(l => NACIONAL.test(l)) || (!!bloco && temSelo(bloco));

    if (!box) {
      box = document.createElement('div');
      box.id = 'aet-painel';
      box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:260px;padding:12px;background:#fff;color:#111;border:2px solid #0b6b3a;border-radius:10px;box-shadow:0 6px 24px #0004;font:13px/1.6 sans-serif';
      box.innerHTML = '<div>Quantidade <input data-k="qtd" type="number" min="1" value="1" style="width:56px;float:right"></div>' +
        '<div style="clear:both">Frete (R$) <input data-k="frete" type="number" min="0" step="0.01" placeholder="auto" style="width:80px;float:right"></div><div data-r style="clear:both"></div>';
      box.addEventListener('input', e => { manual[e.target.dataset.k] = e.target.value; agendar(); });
      document.body.appendChild(box);
    }
    const qtd = Math.max(1, parseInt(manual.qtd, 10) || 1);
    const frete = manual.frete !== '' ? Number(manual.frete) : freteLido;
    const r = calcular({ produto: preco.valor * qtd, frete: frete ?? 0, cambio, cfg,
      nacional: inclusos || doBrasil });
    const nota = { site: 'Imposto informado pela própria página.', incluso: 'Sem imposto a somar (já incluso ou envio do Brasil).',
      calculado: `Estimativa: dólar ${brl(cambio)}${cambioOk ? '' : ' (estimado, ajuste no ícone)'}, ICMS ${Math.round(icmsDe(cfg) * 100)}%${r.cbs ? ' + CBS/IBS' : ''}.` }[r.fonte];
    const html = `<div>Produto: <b style="float:right">${brl(preco.valor * qtd)}</b></div>` +
      `<div>Frete: <b style="float:right">${frete == null ? 'não achei' : frete ? brl(frete) : 'grátis'}</b></div>` +
      `<div>Impostos: <b style="float:right">${brl(r.imposto)}</b></div>` +
      `<div style="border-top:1px solid #ccc;font-size:17px"><b>TOTAL${frete == null ? ' sem frete' : ''}: <span style="float:right">${brl(r.total)}</span></b></div>` +
      `<small style="color:#555">${nota}</small>`;
    const saida = box.querySelector('[data-r]');
    if (saida.dataset.html !== html) { saida.innerHTML = html; saida.dataset.html = html; }
  }

  const rodar = () => { etiquetarCards(); painel(); };
  const agendar = () => { if (!timer) timer = setTimeout(() => { timer = null; rodar(); }, 400); };

  async function iniciar() {
    cfg = await chrome.storage.local.get(PADRAO);
    const c = await chrome.runtime.sendMessage('cambio').catch(() => null);
    cambioOk = !!(Number(cfg.cambio) || c?.valor);
    cambio = Number(cfg.cambio) || c?.valor || 5.65;
    rodar();
  }
  iniciar().then(() => {
    new MutationObserver(agendar).observe(document.body, { childList: true, subtree: true, characterData: true });
    chrome.storage.onChanged.addListener((m) => { if (Object.keys(m).some(k => k in PADRAO)) iniciar(); });
  });
})();
