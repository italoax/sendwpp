// Página genérica para acesso sem token. Não deve citar o serviço nem carregar
// nada de fora: tudo (estilo, desenho e ícone) vai embutido no próprio HTML.
export const unavailablePage = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="theme-color" content="#edf1f0" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#131a1a" media="(prefers-color-scheme: dark)">
  <title>Não foi possível conectar</title>
  <link rel="icon" href="data:,">
  <style>
    :root {
      color-scheme: light dark;
      --bg: #edf1f0; --ink: #172322; --muted: #52615f;
      --cable: #a9b8b5; --body: #2c4744; --pin: #c98a1b;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #131a1a; --ink: #e9efed; --muted: #9baaa7;
        --cable: #3d4d4b; --body: #8fb0ab; --pin: #e5ab45;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; min-height: 100svh; overflow-x: hidden;
      display: flex; flex-direction: column; justify-content: center;
      padding: 48px 0;
      background: var(--bg); color: var(--ink);
      font: 17px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .line { display: flex; align-items: center; gap: 28px; }
    .end { flex: 1; display: flex; align-items: center; }
    .end::before { content: ""; flex: 1; height: 6px; background: var(--cable); }
    /* Sobra de cabo fora da tela, para a animação não abrir um vão na borda. */
    .plug::before { margin-left: -28px; }
    .socket::before { order: 1; }
    svg { display: block; flex: none; width: 92px; height: 72px; }
    .body { fill: var(--body); }
    .pin { fill: var(--pin); }
    .hole { fill: var(--bg); }
    main { width: 100%; max-width: 560px; margin: 48px auto 0; padding: 0 24px; text-align: center; }
    h1 {
      margin: 0 0 12px; font-size: clamp(28px, 6vw, 38px); font-weight: 650;
      line-height: 1.15; letter-spacing: -.02em; text-wrap: balance;
    }
    p { margin: 0; color: var(--muted); text-wrap: balance; }
    a {
      display: inline-block; margin-top: 32px; padding: 12px 24px;
      border-radius: 10px; background: var(--ink); color: var(--bg);
      font-size: 16px; font-weight: 600; text-decoration: none;
    }
    a:hover { background: var(--body); }
    a:focus-visible { outline: 3px solid var(--pin); outline-offset: 3px; }
    @media (prefers-reduced-motion: no-preference) {
      .plug { animation: unplug .7s cubic-bezier(.2, .8, .2, 1) both; }
      @keyframes unplug { from { transform: translateX(28px); } }
    }
  </style>
</head>
<body>
  <div class="line" aria-hidden="true">
    <div class="end plug">
      <svg viewBox="0 0 92 72">
        <path class="body" d="M0 29h16v14H0zM34 10h26a4 4 0 0 1 4 4v44a4 4 0 0 1-4 4H34a20 20 0 0 1-20-20V30a20 20 0 0 1 20-20z"/>
        <path class="pin" d="M64 21h24a4 4 0 0 1 0 8H64zM64 43h24a4 4 0 0 1 0 8H64z"/>
      </svg>
    </div>
    <div class="end socket">
      <svg viewBox="0 0 92 72">
        <path class="body" d="M76 29h16v14H76zM4 4h50a24 24 0 0 1 24 24v16a24 24 0 0 1-24 24H4a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z"/>
        <path class="hole" d="M0 20h26a5 5 0 0 1 0 10H0zM0 42h26a5 5 0 0 1 0 10H0z"/>
      </svg>
    </div>
  </div>
  <main>
    <h1>Não foi possível conectar</h1>
    <p>Este site está indisponível no momento. Tente novamente mais tarde.</p>
    <a href="">Tentar novamente</a>
  </main>
</body>
</html>`;
