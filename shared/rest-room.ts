/**
 * Id da "sala" de descanso: não é uma sala do prédio, é um lugar de passagem. O agente ocioso há um tempo sai da sala de
 * produção (OpenBot, Claude, Codex...) e circula pelas áreas comuns (copa, lounge, banheiros) até voltar a trabalhar.
 * O servidor só troca o `roomId` do agente por este id; é o cliente que o desenha nas áreas comuns.
 */
export const REST_ROOM_ID = '~descanso';
