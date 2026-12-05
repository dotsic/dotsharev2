# dotshare

Um app web leve para compartilhar **uma janela específica** com amigos via **WebRTC (P2P)** — sem voz, sem câmera, sem cadastro e **sem precisar de servidor backend** (hospedagem 100% grátis na Vercel, sem cartão de crédito).

## Como funciona

- Usa **MQTT sobre WebSocket seguro (`wss://`)** via broker público (`broker.emqx.io` com fallback para `broker.hivemq.com`) apenas para apresentar os navegadores da mesma sala.
- Depois que os amigos se encontram na sala, o vídeo e o áudio da janela vão **direto P2P** entre os computadores via WebRTC.
- Qualquer participante da sala pode clicar em **Compartilhar janela** — inclusive mais de uma pessoa ao mesmo tempo.

## Recursos

- Salas privadas com link direto (`/sala/codigo`).
- Escolha de **janela específica**, aba ou tela inteira, com opção de áudio da janela.
- Qualidade configurável: resolução (`720p`, `1080p`, `Original`), FPS (`30`/`60`) e prioridade (`Fluidez` vs `Nitidez`).
- **Trocar janela** durante a transmissão sem desconectar quem está assistindo.
- Controles no player: volume/mudo, tela cheia, Picture-in-Picture (PiP), foco em tela e **Stats** ao vivo (resolução, FPS e bitrate).

---

## Como colocar no ar grátis na Vercel (sem cartão de crédito)

1. Suba os arquivos desta pasta para um repositório no **GitHub** (pode ser **Privado**).
2. Acesse **[vercel.com](https://vercel.com/)** e faça login com sua conta do **GitHub**.
3. Clique em **Add New → Project** e importe o repositório `dotshare`.
4. **Não precisa mudar nenhuma configuração** (Framework: `Other`, sem comando de build) — clique em **Deploy**.
5. Em poucos segundos você recebe o link `https://dotshare-xxxx.vercel.app` com **HTTPS automático** e **sem hibernar**.
6. Abra o link, entre em uma sala, clique em **Copiar link** e mande para o seu amigo!

---

## Estrutura dos arquivos

- `index.html` — Telas do lobby e da sala.
- `styles.css` — Tema escuro moderno em modo teatro.
- `app.js` — Lógica WebRTC P2P com Trystero, captura de janela (`getDisplayMedia`) e controles do player.
- `vercel.json` — Permite abrir links diretos como `/sala/meu-codigo` na Vercel sem erro 404.
