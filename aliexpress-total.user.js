// ==UserScript==
// @name         AliExpress: Preço Total
// @namespace    https://github.com/ClownEnjoyer/repo-do-claude
// @version      1.0.20
// @description  Mostra produto + frete + impostos na busca e na página do produto.
// @match        https://*.aliexpress.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      economia.awesomeapi.com.br
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/ClownEnjoyer/repo-do-claude/main/aliexpress-total.user.js
// @downloadURL  https://raw.githubusercontent.com/ClownEnjoyer/repo-do-claude/main/aliexpress-total.user.js
// ==/UserScript==
// Regras de imposto (conferidas em 26/12/2026). Se a lei mudar, ajuste aqui.
// ICMS de remessa por UF (tabela Comsefaz de 22/12/2025): 20% AC AL BA CE PB PI RN RR SE; 19% PA; 18% AP; 17% demais + DF (MG é 17%)
const ICMS_UF = { AC:20, AL:20, BA:20, CE:20, PB:20, PI:20, RN:20, RR:20, SE:20, PA:19, AP:18 };
const PADRAO = { uf: 'RJ', icms: '', cbs: 10.5, cambio: '', inclui: false };

function icmsDe(cfg) {
  return cfg.icms !== '' && cfg.icms != null ? Number(cfg.icms) / 100 : (ICMS_UF[cfg.uf] ?? 17) / 100;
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
  }
};

// AliExpress cobrou 6,074 num pagamento de 26/12/2026, com o comercial em 5,649
const AJUSTE_ALI = 6.074 / 5.649;

// Cotação comercial, guardada por 6 h. Se a consulta falhar, usa a última salva.
function cotacaoComercial() {
  return new Promise(ok => {
    const cache = GM_getValue('cache', null);
    if (cache && Date.now() - cache.quando < 6 * 3600e3) return ok(cache.valor);
    const falhou = () => ok(cache?.valor ?? null);
    GM_xmlhttpRequest({
      method: 'GET', url: 'https://economia.awesomeapi.com.br/json/last/USD-BRL', timeout: 8000,
      onerror: falhou, ontimeout: falhou,
      onload: r => {
        try {
          const valor = Number(JSON.parse(r.responseText).USDBRL.bid);
          if (!(valor > 3 && valor < 10)) return falhou();
          GM_setValue('cache', { valor, quando: Date.now() });
          ok(valor);
        } catch { falhou(); }
      }
    });
  });
}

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
    || !!raiz.querySelector('img[alt="Do Brasil" i], img[title="Do Brasil" i], img[src*="S2dc5b602e287482090ca51994127b6d6"]');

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

  // Mesma altura na fileira: a referência é a linha do preço, com espaço para uma linha extra
  function alinhar(itens) {
    const fileiras = new Map();
    for (const item of itens) {
      const chave = Math.round(item.card.getBoundingClientRect().top / 10);
      if (!fileiras.has(chave)) fileiras.set(chave, []);
      fileiras.get(chave).push(item);
    }
    for (const fileira of fileiras.values()) {
      const alvo = Math.max(...fileira.map(i => i.preco.getBoundingClientRect().bottom)) + 26;
      for (const { card, tag } of fileira) {
        const topo = `${Math.round(alvo - card.getBoundingClientRect().top - card.clientTop)}px`;
        if (tag.style.top !== topo) tag.style.top = topo;
      }
    }
  }

  const miniatura = a => {
    const larguras = [...a.querySelectorAll('img')].map(i => i.getBoundingClientRect().width).filter(w => w > 0);
    return larguras.length > 0 && Math.max(...larguras) >= 30 && Math.max(...larguras) < 100;
  };
  const linksDe = raiz => [...raiz.querySelectorAll('a[href*="/item/"]')].filter(a => !miniatura(a));

  function etiquetarCards() {
    // Pedidos já feitos (lista e detalhes) não precisam de cálculo
    if (/^\/p\/order\//i.test(location.pathname)) return document.querySelectorAll('.aet-tag').forEach(t => t.remove());
    const itens = [];
    for (const a of document.querySelectorAll('a[href*="/item/"]')) a.classList.toggle('aet-mini', miniatura(a));
    for (const a of linksDe(document)) {
      const id = (a.href.match(/\/item\/(\d+)/) || [])[1];
      if (!id) continue;
      // sobe enquanto o bloco só tiver links para o mesmo item
      let card = a;
      while (card.parentElement && card.parentElement !== document.body &&
             linksDe(card.parentElement).every(x => x.href.includes(id)) &&
             card.parentElement.textContent.length < 600) card = card.parentElement;
      if (card.getBoundingClientRect().width < 140) continue;
      const preco = precoPrincipal(card, '.aet-mini');
      if (!preco) continue;
      const minimo = card.textContent.match(/gr[áa]tis (?:acima de|a partir de)\s*(R\$\s*[\d.]+(?:,\d{1,2})?)/i);
      const frete = freteDe(card.textContent) ?? (minimo && preco.valor >= lerValor(minimo[1]) ? 0 : null);
      const r = calcular({ produto: preco.valor, frete: frete ?? 0, cambio, cfg, nacional: NACIONAL.test(card.textContent) || temSelo(card) });
      const chave = [r.total.toFixed(2), frete, cambioOk].join('|');
      const iguais = [...(card.parentElement || card).querySelectorAll(`.aet-tag[data-item="${id}"]`)];
      let tag = iguais.find(t => t.parentElement === card) || null;
      iguais.forEach(t => { if (t !== tag) t.remove(); });
      if (tag && tag.dataset.chave === chave) { itens.push({ card, tag, preco: preco.el }); continue; }
      if (!tag) {
        tag = document.createElement('div');
        tag.className = 'aet-tag';
        tag.dataset.item = id;
        tag.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;gap:6px;position:absolute;left:0;right:0;height:auto!important;min-height:0!important;width:auto!important;box-sizing:border-box;margin:0;z-index:5;white-space:nowrap;overflow:hidden;padding:5px 9px;border-radius:8px;background:#eaf6ef;color:#0b5c33;font-family:'Segoe UI',Inter,system-ui,sans-serif;font-size:13px;line-height:normal;text-align:left";
        card.appendChild(tag);
        // mais espaço entre as fileiras (no carrossel a altura é fixa, então não mexe)
        if (!card.closest('.slick-slider, [class*="slider"], [class*="carousel"]'))
          card.style.setProperty('margin-bottom', '40px', 'important');
        if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
      }
      tag.dataset.chave = chave;
      const total = document.createElement('b');
      total.style.cssText = 'flex:0 0 auto;font-size:15px;font-weight:700;color:#0b5c33';
      total.textContent = brl(r.total);
      const detalhe = document.createElement('span');
      detalhe.style.cssText = 'flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:11px;font-weight:400;color:#4d7a63';
      detalhe.textContent = `${r.imposto ? 'imp. ' + brl(r.imposto) : 'sem imposto'}${frete == null ? ' · +frete' : ''}${cambioOk ? '' : ' *'}`;
      tag.replaceChildren(total, detalhe);
      tag.title = `≈ ${total.textContent} · ${detalhe.textContent}\nTotal estimado${cambioOk ? '' : ' (dólar estimado)'}`;
      itens.push({ card, tag, preco: preco.el });
    }
    alinhar(itens);
  }

  function painel() {
    let box = document.getElementById('aet-painel');
    if (!/\/item\/\d+/.test(location.pathname)) return box?.remove();
    if (manual.url !== location.pathname) { manual = { url: location.pathname, frete: '', qtd: 1 }; box?.remove(); box = null; }
    const principal = document.querySelector('[class*="price-default--current--"]');
    const preco = principal && lerValor(principal.textContent.replace(/\s/g, '')) != null
      ? { valor: lerValor(principal.textContent.replace(/\s/g, '')) }
      : precoPrincipal(document.body, 'a[href*="/item/"]');
    if (!preco) return box?.remove();

    // Linhas curtas fora das recomendações
    const linhas = [...document.querySelectorAll('div,span,p,strong')]
      .filter(e => !nosso(e) && !e.closest('a[href*="/item/"]') && !e.querySelector('a[href*="/item/"], .aet-tag') && e.textContent.length < 140 && e.getClientRects().length)
      .map(e => e.textContent.replace(/\s+/g, ' ').trim());
    
    const inclusos = linhas.some(l => /impostos? (já )?(inclus|incluíd)/i.test(l));

    const bloco = blocoDeCompra();
    const doBloco = bloco ? [...bloco.querySelectorAll('div,span,p,strong')].map(e => e.textContent.length < 140 ? freteDe(e.textContent) : null).filter(v => v != null) : [];
    const fretes = doBloco.length ? doBloco : linhas.map(freteDe).filter(v => v != null);
    const forte = bloco && [...bloco.querySelectorAll('strong')].find(e => !nosso(e) && SO_PRECO.test(e.textContent.replace(/\s/g, '')) && !riscado(e));
    const XPATH_FRETE = '//*[@id="root"]/div/div[1]/div/div[2]/div/div/div[4]/div[1]/div/div/div[1]/span[2]/span/strong';
    const alvo = document.evaluate(XPATH_FRETE, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue?.textContent.replace(/\s+/g, ' ').trim() || '';
    // só vale se for mesmo um preço ou "frete grátis"; senão usa a busca de reserva
    const doXpath = SO_PRECO.test(alvo.replace(/\s/g, '')) ? lerValor(alvo.replace(/\s/g, '')) : /^frete gr[áa]tis$/i.test(alvo) ? 0 : null;
    let freteLido = doXpath != null ? doXpath : forte ? lerValor(forte.textContent.replace(/\s/g, '')) : fretes.find(v => v > 0) ?? fretes[0] ?? null;
    const envio = document.querySelector('.dynamic-shipping');
    let gratisAcima = null;
    if (envio) {
      const textos = [...envio.querySelectorAll('strong')].map(e => e.textContent.replace(/\s+/g, ' ').trim());
      const minimo = textos.map(t => t.match(/gr[áa]tis (?:acima de|a partir de) (R\$\s*[\d.,]+)/i)).find(Boolean);
      const valor = textos.find(t => SO_PRECO.test(t.replace(/\s/g, '')));
      if (minimo) gratisAcima = lerValor(minimo[1]);
      freteLido = valor ? lerValor(valor) : textos.some(t => /^frete gr[áa]tis$/i.test(t)) ? 0 : minimo ? null : freteLido;
    }
    const doBrasil = linhas.some(l => NACIONAL.test(l)) || (!!bloco && temSelo(bloco));

    if (!box) {
      box = document.createElement('div');
      box.id = 'aet-painel';
      box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:260px;box-sizing:border-box;padding:12px 14px;background:#eaf6ef;color:#0b5c33;border-radius:8px;box-shadow:0 6px 24px #0003;font:13px/1.7 \'Segoe UI\',Inter,system-ui,sans-serif;text-align:left';
      const campo = 'float:right;box-sizing:border-box;height:22px;margin:0 0 4px;padding:0 6px;background:#fff;color:#0b5c33;border:1px solid #cfe5d8;border-radius:6px;font:inherit;line-height:20px;text-align:right';
      box.innerHTML = '<div style="color:#4d7a63">Quantidade <input data-k="qtd" type="number" min="1" value="1" style="width:80px;' + campo + '"></div>' +
        '<div style="clear:both;color:#4d7a63">Frete (R$) <input data-k="frete" type="number" min="0" step="0.01" placeholder="auto" style="width:80px;' + campo + '"></div><div data-r style="clear:both"></div>';
      box.addEventListener('input', e => { manual[e.target.dataset.k] = e.target.value; agendar(); });
      document.body.appendChild(box);
    }
    const qtd = Math.max(1, parseInt(manual.qtd, 10) || 1);
    const atingiu = gratisAcima != null && preco.valor * qtd >= gratisAcima;
    const frete = manual.frete !== '' ? Number(manual.frete) : freteLido ?? (atingiu ? 0 : null);
    const r = calcular({ produto: preco.valor * qtd, frete: frete ?? 0, cambio, cfg,
      nacional: inclusos || doBrasil });
    const nota = { site: 'Imposto informado pela própria página.', incluso: 'Sem imposto a somar (já incluso ou envio do Brasil).',
      calculado: `Estimativa: dólar ${brl(cambio)}${cambioOk ? '' : ' (estimado, ajuste no menu)'}, ICMS ${Math.round(icmsDe(cfg) * 100)}%${r.cbs ? ' + CBS/IBS' : ''}. Cupons/moedas da conta não entram: no carrinho pode sair menor.` }[r.fonte];
    const html = `<div style="color:#4d7a63">Produto: <b style="float:right;color:#0b5c33">${brl(preco.valor * qtd)}</b></div>` +
      `<div style="color:#4d7a63">Frete: <b style="float:right;color:#0b5c33">${frete == null ? 'não achei' : frete ? brl(frete) : 'grátis'}</b></div>` +
      `<div style="color:#4d7a63">Impostos: <b style="float:right;color:#0b5c33">${brl(r.imposto)}</b></div>` +
      `<div style="border-top:1px solid #cfe5d8;margin-top:4px;padding-top:4px;font-size:17px"><b style="color:#0b5c33">TOTAL${frete == null ? ' sem frete' : ''}: <span style="float:right">${brl(r.total)}</span></b></div>` +
      `<small style="display:block;margin-top:4px;font-size:11px;line-height:1.5;color:#4d7a63">${frete == null && gratisAcima ? `Frete grátis só acima de ${brl(gratisAcima)}; abaixo disso a página não mostra o valor. ` : ''}${nota}</small>`;
    const saida = box.querySelector('[data-r]');
    if (saida.dataset.html !== html) { saida.innerHTML = html; saida.dataset.html = html; }
  }

  const rodar = () => { etiquetarCards(); painel(); };
  const agendar = () => { if (!timer) timer = setTimeout(() => { timer = null; rodar(); }, 400); };

  async function iniciar() {
    cfg = await chrome.storage.local.get(PADRAO);
    const manualDolar = Number(cfg.cambio);
    const comercial = manualDolar > 0 ? null : await cotacaoComercial();
    cambioOk = manualDolar > 0 || comercial != null; // falso só quando cai no valor fixo
    cambio = manualDolar > 0 ? manualDolar : comercial != null ? comercial * AJUSTE_ALI : 6.074;
    rodar();
  }
  iniciar().then(() => {
    new MutationObserver(agendar).observe(document.body, { childList: true, subtree: true, characterData: true });
    chrome.storage.onChanged.addListener((m) => { if (Object.keys(m).some(k => k in PADRAO)) iniciar(); });
  });
})();
