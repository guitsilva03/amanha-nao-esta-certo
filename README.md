# Amanhã Não Está Certo — Pedro Teixeira da Mota

Website da digressão **Amanhã Não Está Certo** (Bridgetown), com mapa vetorial interativo de Portugal Continental, Madeira, Açores e Tour Europa, lugares livres e preços atualizados automaticamente das bilheteiras oficiais.

## Correr localmente

```bash
npm run dev
```

Abre `http://127.0.0.1:4173/`.

## Publicação ativa no GitHub Pages

O workflow `.github/workflows/deploy-pages.yml` publica automaticamente o site no GitHub Pages a cada `push` em `main` e atualiza o ficheiro `data/live-availability.json` com a disponibilidade ao vivo das plataformas de bilhetes de forma automática.

Para ativar no teu repositório GitHub:
1. Vai a **Settings → Pages**.
2. Em **Build and deployment → Source**, escolhe **GitHub Actions**.
