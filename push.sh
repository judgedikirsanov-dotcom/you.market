#!/usr/bin/env bash
# ============================================================================
# push.sh — одна команда для отправки изменений в репозиторий
# judgedikirsanov-dotcom/you.market: первая отправка и все следующие.
#   bash push.sh                 — коммит «Обновление продукта» и отправка
#   bash push.sh "текст коммита" — свой текст коммита
#   bash push.sh --dry-run       — показать, что будет отправлено, не отправляя
# Сам скрипт в коммит не попадает: он исключён из добавления.
# ============================================================================
set -euo pipefail
REPO_URL="https://github.com/judgedikirsanov-dotcom/you.market.git"
cd "$(dirname "$0")"

DRY=0
if [ "${1:-}" = "--dry-run" ]; then DRY=1; shift; fi
MSG="${1:-Обновление продукта}"

git config user.email >/dev/null 2>&1 || {
  echo "git не знает, кто вы. Один раз выполните:"
  echo "  git config --global user.name  \"Ваше имя\""
  echo "  git config --global user.email \"почта@example.com\""
  exit 1
}
[ -d .git ] || { git init -q && git symbolic-ref HEAD refs/heads/main; echo "создан репозиторий (ветка main)"; }
git add -A -- . ':(exclude)push.sh'
if git diff --cached --quiet; then
  echo "изменений нет — коммитить нечего"
else
  git commit -q -m "$MSG"
fi
git remote add origin "$REPO_URL" 2>/dev/null || git remote set-url origin "$REPO_URL"

if [ "$DRY" = 1 ]; then
  echo "сухой прогон: подготовлено, но не отправлено:"
  git log --oneline -2 || true
  git status --short
  exit 0
fi

# если на GitHub что-то правили напрямую, поверх этого:
if git rev-parse -q --verify HEAD >/dev/null 2>&1 \
   && git ls-remote --heads origin main | grep -q refs/heads/main; then
  git pull --rebase -q origin main
elif ! git rev-parse -q --verify HEAD >/dev/null 2>&1 \
   && git ls-remote --heads origin main | grep -q refs/heads/main; then
  echo "ОШИБКА: на GitHub уже есть история, а локально её нет."
  echo "Выполните: git fetch origin && git merge origin/main"
  exit 1
fi

git push -u origin main
echo "отправлено: $REPO_URL"
