#!/bin/sh
# Туннель и его сторож.
#
# autossh перезапускает ssh, только когда тот вышел. Но туннель умирает и молча: SSH-
# соединение живо, порт 443 слушается, а соединения через проброс висят или рвутся —
# сервер Вадима потерял маршрут до телеграма, сменил порядок адресов (так было с IPv6)
# или его sshd держит старое состояние. Прежний healthcheck (`nc -z`) видел только
# открытый порт и в таком случае показывал «healthy», а бот молчал часами, пока кто-нибудь
# не пересоздаст контейнер руками.
#
# Сторож раз в минуту открывает через проброс настоящее TLS-соединение с телеграмом. Три
# неудачи подряд — сигнал USR1 autossh: по нему он убивает ssh и поднимает новое
# соединение. Если умер сам autossh, контейнер выходит, и docker поднимает его заново.
set -u

# Шаг проверки и разгон после старта; переопределяются только для проверки сторожа.
EVERY="${TUNNEL_CHECK_SECONDS:-60}"
WARMUP="${TUNNEL_WARMUP_SECONDS:-30}"

autossh -M 0 -N -F /etc/ssh/tg_config \
  -L 0.0.0.0:443:api.telegram.org:443 it-opt-proxy &
AUTOSSH=$!

# Проверка сквозь туннель: имя то же, что у бота, поэтому сертификат проверяется по-
# настоящему, а адрес — свой проброс. 302 от корня телеграма — это успех.
through_tunnel() {
  curl -s -o /dev/null --max-time 15 \
    --resolve api.telegram.org:443:127.0.0.1 https://api.telegram.org/
}

failures=0
sleep "$WARMUP"
while kill -0 "$AUTOSSH" 2>/dev/null; do
  if through_tunnel; then
    if [ "$failures" -gt 0 ]; then
      echo "сторож: телеграм через туннель снова отвечает"
    fi
    failures=0
  else
    failures=$((failures + 1))
    echo "сторож: телеграм через туннель не отвечает ($failures из 3)"
    if [ "$failures" -ge 3 ]; then
      echo "сторож: пересоздаю SSH-соединение"
      kill -USR1 "$AUTOSSH"
      failures=0
      sleep "$WARMUP"
    fi
  fi
  sleep "$EVERY"
done

echo "сторож: autossh завершился, контейнер перезапустится"
exit 1
