import type { TurnEvent } from '../game/types';
import { apiClient } from './apiClient';

export interface ApiGamePlayer {
  inGameName: string;
  isAi: boolean;
  isEliminated: boolean;
  isForfeited: boolean;
  userId?: number;
}

export interface GameMessage {
  id: number;
  senderUserId: number | null;
  senderName: string;
  content: string;
  createdAt: string;
}

export interface GetMessagesResponse {
  messages: GameMessage[];
  canSend: boolean;
  cannotSendReason: string | null;
}

export interface SendMessageResponse {
  message: GameMessage;
}

export interface ApiMapConfig {
  mapSize?: string;
  mapWidth?: number;
  mapHeight?: number;
  planetCount?: number;
  seed?: number;
  galaxyShape?: string;
  visibility?: string;
  planetMultipliers?: string;
  flexibleMovement?: string;
  gameType?: string;
}

export interface ApiGame {
  id: number;
  name: string;
  createdByUserId?: number;
  /** Set when the list/detail payload includes an explicit creator flag. */
  isCreator?: boolean;
  status: 'waiting_for_players' | 'in_progress' | 'finished';
  playMode: 'pass_and_play' | 'async_multiplayer';
  alertState:
    | 'your_turn'
    | 'in_progress'
    | 'waiting'
    | 'waiting_for_players'
    | 'finished';
  isMyTurn: boolean;
  hasInProgressActions: boolean;
  isOpenLobby?: boolean;
  mapConfig?: ApiMapConfig;
  players: ApiGamePlayer[];
  currentPlayerName: string;
  roundNumber: number;
  turnNumber: number;
  createdAt: string;
  /** Latest turn, seat, invite, chat, or game-row change. Omitted by older payloads. */
  lastActivityAt?: string;
  /** Server decision for the signed-in member. Omitted by older payloads. */
  canDelete?: boolean;
  unreadMessageCount: number;
  blockedPlayers?: ApiBlockedPlayer[];
}

export interface ApiOpenGameHost {
  id: number;
  username: string;
}

export interface ApiBlockedPlayer {
  id: number;
  username: string;
  inGameName: string;
}

export interface ApiOpenGame {
  id: number;
  name: string;
  status: ApiGame['status'];
  host: ApiOpenGameHost | null;
  mapConfig: ApiMapConfig;
  humanFilled: number;
  humanTotal: number;
  aiCount: number;
  isOpenLobby: boolean;
  players: ApiGamePlayer[];
  createdAt: string;
  blockedPlayers: ApiBlockedPlayer[];
}

export interface InProgressTurnPayload {
  partialStateJson: string;
  queuedOrders: Array<{
    fromPlanetId: string;
    toPlanetId: string;
    shipCount: number;
    builderCount?: number;
    stops?: Array<{ x: number; y: number; planetId?: string; structureId?: string }>;
    holdFleetId?: string;
    redirectFleetId?: string;
    splitFleetId?: string;
  }>;
}

export interface ApiGameDetail extends ApiGame {
  stateJson: string;
  inProgressActions: InProgressTurnPayload | null;
  latestEvents: TurnEvent[];
  finalStateJson?: unknown | null;
}

export interface SubmitTurnPayload {
  actions: unknown[];
  resultingState: unknown;
  turnNumber: number;
  roundNumber: number;
  events?: TurnEvent[];
}

export interface CreateGamePayload {
  name: string;
  playMode: 'async_multiplayer';
  mapConfig: {
    mapSize: string;
    mapWidth: number;
    mapHeight: number;
    planetCount: number;
    seed: number;
    galaxyShape?: string;
    visibility?: string;
    planetMultipliers?: string;
    flexibleMovement?: string;
    gameType?: string;
  };
  playerSlots: Array<{
    type: 'human' | 'ai';
    userId: number | null;
    name: string;
    difficulty?: string;
  }>;
  /** Fully-generated initial GameState serialised as JSON. When provided the
   *  backend stores it directly and skips running the engine init script. */
  stateJson?: string;
}

export interface ApiInvite {
  id: number;
  game: { id: number; name: string };
  inviter: { id: number; username: string };
  createdAt: string;
}

interface ApiGamePlayerRaw {
  in_game_name: string;
  is_ai: boolean;
  is_eliminated: boolean;
  is_forfeited?: boolean;
  user_id?: number;
}

interface ApiCreatedByRaw {
  id?: number;
}

interface ApiGameRaw {
  id: number;
  name: string;
  created_by_user_id?: number | string;
  creator_id?: number | string;
  created_by?: ApiCreatedByRaw;
  is_creator?: boolean;
  you_created_this?: boolean;
  status: 'waiting_for_players' | 'in_progress' | 'finished';
  play_mode: 'pass_and_play' | 'async_multiplayer';
  alert_state: ApiGame['alertState'];
  is_my_turn: boolean;
  has_in_progress_actions: boolean;
  is_open_lobby?: boolean;
  map_config?: ApiMapConfig;
  players: ApiGamePlayerRaw[];
  current_player_name: string;
  round_number: number;
  turn_number: number;
  created_at: string;
  last_activity_at?: string;
  can_delete?: boolean;
  unread_message_count: number;
  blocked_players?: Array<{
    id: number;
    username: string;
    in_game_name: string;
  }>;
}

interface ApiOpenGameRaw {
  id: number;
  name: string;
  status: ApiGameRaw['status'];
  host: { id: number; username: string } | null;
  map_config: ApiMapConfig;
  human_filled: number;
  human_total: number;
  ai_count: number;
  is_open_lobby: boolean;
  players: ApiGamePlayerRaw[];
  created_at: string;
  blocked_players?: Array<{
    id: number;
    username: string;
    in_game_name: string;
  }>;
}

interface InProgressActionsRaw {
  partial_state_json: string;
  queued_orders: InProgressTurnPayload['queuedOrders'];
}

interface GamesListResponse {
  games: ApiGameRaw[];
}

interface GameDetailResponse {
  game: {
    id: number;
    name: string;
    created_by_user_id?: number | string;
    creator_id?: number | string;
    status: ApiGameRaw['status'];
    play_mode: ApiGameRaw['play_mode'];
    round_number: number;
    turn_number: number;
    players?: ApiGamePlayerRaw[];
    current_player_name?: string;
    has_in_progress_actions?: boolean;
    created_at?: string;
    unread_message_count?: number;
    is_open_lobby?: boolean;
    map_config?: ApiMapConfig;
  };
  state_json: string;
  is_my_turn: boolean;
  alert_state: ApiGameRaw['alert_state'];
  in_progress_actions: InProgressActionsRaw | null;
  latest_events?: TurnEvent[];
  final_state_json?: unknown | null;
}

interface CreateGameResponseRaw {
  game: ApiGameRaw;
  state_json: string;
}

export interface CreateGameResponse {
  game: ApiGame;
  stateJson: string;
}

interface InvitesListResponse {
  invites: ApiInviteRaw[];
}

interface ApiInviteRaw {
  id: number;
  game: { id: number; name: string };
  inviter: { id: number; username: string };
  created_at: string;
}

interface AcceptInviteResponse {
  accepted: boolean;
  game_started: boolean;
}

function toOptionalUserId(value: unknown): number | undefined {
  if (value == null || value === '') {
    return undefined;
  }
  const id = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(id) ? id : undefined;
}

/** True when the authenticated user created this game (for edit / host delete UI). */
export function isCurrentUserGameCreator(
  game: ApiGame,
  userId: number | undefined,
  username?: string,
): boolean {
  if (game.isCreator === true) {
    return true;
  }

  if (userId != null) {
    const myId = Number(userId);
    const creatorId = toOptionalUserId(game.createdByUserId);
    if (creatorId != null && creatorId === myId) {
      return true;
    }

    // Backend places the creator in turn-order slot 0 with their user_id.
    const slot0 = game.players[0];
    if (
      slot0 != null &&
      !slot0.isAi &&
      slot0.userId != null &&
      Number(slot0.userId) === myId
    ) {
      return true;
    }
  }

  // Fallback when list payload omits creator ids: slot 0 is the creator's in-game name.
  if (username != null && username.trim() !== '') {
    const slot0 = game.players[0];
    if (
      slot0 != null &&
      !slot0.isAi &&
      slot0.inGameName.trim().toLowerCase() === username.trim().toLowerCase()
    ) {
      return true;
    }
  }

  return false;
}

/** Idle this long, any member may delete. Matches Game::MEMBER_DELETE_IDLE_DAYS. */
export const STALE_GAME_MS = 7 * 24 * 60 * 60 * 1000;

/** True when the latest known activity is a week old or older. */
export function isAsyncGameIdle(game: ApiGame, nowMs = Date.now()): boolean {
  const stamp = game.lastActivityAt;
  if (stamp == null || stamp.trim() === '') {
    return false;
  }
  const touchedAt = Date.parse(stamp);
  if (Number.isNaN(touchedAt)) {
    return false;
  }
  return nowMs - touchedAt >= STALE_GAME_MS;
}

/**
 * True when this member may delete the async game.
 * The list payload's canDelete flag is authoritative. Without it: creator,
 * sole sitting-in human, any member of a finished game, or any member once
 * the game has not been touched for a week.
 */
export function canDeleteAsyncGame(
  game: ApiGame,
  userId: number | undefined,
  username?: string,
): boolean {
  if (game.canDelete === true) {
    return true;
  }
  if (game.canDelete === false) {
    return false;
  }

  if (game.status === 'finished' || isAsyncGameIdle(game)) {
    return true;
  }

  if (isCurrentUserGameCreator(game, userId, username)) {
    return true;
  }

  const sittingInHumans = game.players.filter(
    (player) => !player.isAi && player.userId != null && player.isForfeited !== true,
  );
  if (sittingInHumans.length !== 1) {
    return false;
  }

  const remaining = sittingInHumans[0];
  if (userId != null && remaining.userId === Number(userId)) {
    return true;
  }
  if (
    username != null &&
    username.trim() !== '' &&
    remaining.inGameName.trim().toLowerCase() === username.trim().toLowerCase()
  ) {
    return true;
  }

  return false;
}

function mapBlockedPlayers(
  rows: Array<{ id: number; username: string; in_game_name: string }> | undefined,
): ApiBlockedPlayer[] {
  return (rows ?? []).map((row) => ({
    id: row.id,
    username: row.username,
    inGameName: row.in_game_name,
  }));
}

function mapGamePlayer(api: ApiGamePlayerRaw): ApiGamePlayer {
  return {
    inGameName: api.in_game_name,
    isAi: api.is_ai,
    isEliminated: api.is_eliminated,
    isForfeited: api.is_forfeited === true,
    userId: toOptionalUserId(api.user_id),
  };
}

function mapGame(api: ApiGameRaw): ApiGame {
  const createdByUserId =
    toOptionalUserId(api.created_by_user_id) ??
    toOptionalUserId(api.creator_id) ??
    toOptionalUserId(api.created_by?.id);

  return {
    id: api.id,
    name: api.name,
    createdByUserId,
    isCreator: api.is_creator === true || api.you_created_this === true ? true : undefined,
    status: api.status,
    playMode: api.play_mode,
    alertState: api.alert_state,
    isMyTurn: api.is_my_turn,
    hasInProgressActions: api.has_in_progress_actions,
    isOpenLobby: api.is_open_lobby === true,
    mapConfig: api.map_config,
    players: api.players.map(mapGamePlayer),
    currentPlayerName: api.current_player_name ?? '',
    roundNumber: api.round_number,
    turnNumber: api.turn_number,
    createdAt: api.created_at,
    lastActivityAt: api.last_activity_at,
    canDelete: typeof api.can_delete === 'boolean' ? api.can_delete : undefined,
    unreadMessageCount: api.unread_message_count ?? 0,
    blockedPlayers: mapBlockedPlayers(api.blocked_players),
  };
}

function mapInProgressActions(api: InProgressActionsRaw): InProgressTurnPayload {
  return {
    partialStateJson: api.partial_state_json,
    queuedOrders: api.queued_orders,
  };
}

function mapGameDetail(data: GameDetailResponse): ApiGameDetail {
  const { game } = data;
  const base = mapGame({
    id: game.id,
    name: game.name,
    created_by_user_id: game.created_by_user_id,
    creator_id: game.creator_id,
    status: game.status,
    play_mode: game.play_mode,
    alert_state: data.alert_state,
    is_my_turn: data.is_my_turn,
    has_in_progress_actions:
      game.has_in_progress_actions ?? data.in_progress_actions != null,
    is_open_lobby: game.is_open_lobby,
    map_config: game.map_config,
    players: game.players ?? [],
    current_player_name: game.current_player_name ?? '',
    round_number: game.round_number,
    turn_number: game.turn_number,
    created_at: game.created_at ?? '',
    unread_message_count: game.unread_message_count ?? 0,
  });

  return {
    ...base,
    stateJson: data.state_json,
    inProgressActions: data.in_progress_actions
      ? mapInProgressActions(data.in_progress_actions)
      : null,
    latestEvents: data.latest_events ?? [],
    finalStateJson: data.final_state_json ?? null,
  };
}

function mapInvite(api: ApiInviteRaw): ApiInvite {
  return {
    id: api.id,
    game: api.game,
    inviter: api.inviter,
    createdAt: api.created_at,
  };
}

function mapOpenGame(api: ApiOpenGameRaw): ApiOpenGame {
  return {
    id: api.id,
    name: api.name,
    status: api.status,
    host: api.host,
    mapConfig: api.map_config ?? {},
    humanFilled: api.human_filled,
    humanTotal: api.human_total,
    aiCount: api.ai_count,
    isOpenLobby: api.is_open_lobby === true,
    players: (api.players ?? []).map(mapGamePlayer),
    createdAt: api.created_at,
    blockedPlayers: mapBlockedPlayers(api.blocked_players),
  };
}

export function humanSeatCounts(players: ApiGamePlayer[]): {
  filled: number;
  total: number;
  aiCount: number;
} {
  const humans = players.filter((player) => !player.isAi);
  return {
    filled: humans.filter((player) => player.userId != null).length,
    total: humans.length,
    aiCount: players.filter((player) => player.isAi).length,
  };
}

export async function listGames(): Promise<ApiGame[]> {
  const data = await apiClient.get<GamesListResponse>('/games');
  return data.games.map(mapGame);
}

export async function listOpenGames(): Promise<{ games: ApiOpenGame[]; count: number }> {
  const data = await apiClient.get<{ games: ApiOpenGameRaw[]; count: number }>(
    '/games/open',
  );
  return {
    games: data.games.map(mapOpenGame),
    count: data.count,
  };
}

export async function joinOpenGame(
  id: number,
): Promise<{ shouldStart: boolean; game: ApiOpenGame }> {
  const data = await apiClient.post<{
    joined: boolean;
    should_start: boolean;
    game: ApiOpenGameRaw;
  }>(`/games/${id}/join`);
  return {
    shouldStart: data.should_start === true,
    game: mapOpenGame(data.game),
  };
}

export async function leaveOpenGame(id: number): Promise<void> {
  await apiClient.post(`/games/${id}/leave`);
}

export async function startOpenGame(
  id: number,
  stateJson: string,
): Promise<{ game: ApiGame; stateJson: string }> {
  const data = await apiClient.post<CreateGameResponseRaw>(`/games/${id}/start`, {
    state_json: stateJson,
  });
  return {
    game: mapGame(data.game),
    stateJson: data.state_json,
  };
}

export async function getGame(id: number): Promise<ApiGameDetail> {
  const data = await apiClient.get<GameDetailResponse>(`/games/${id}`);
  return mapGameDetail(data);
}

export async function createGame(payload: CreateGamePayload): Promise<CreateGameResponse> {
  const body: Record<string, unknown> = {
    name: payload.name,
    play_mode: payload.playMode,
    map_config: payload.mapConfig,
    player_slots: payload.playerSlots.map((slot) => ({
      type: slot.type,
      user_id: slot.userId,
      name: slot.name,
      ...(slot.difficulty != null ? { difficulty: slot.difficulty } : {}),
    })),
  };
  if (payload.stateJson != null) {
    body.state_json = payload.stateJson;
  }
  const data = await apiClient.post<CreateGameResponseRaw>('/games', body);
  return {
    game: mapGame(data.game),
    stateJson: data.state_json,
  };
}

export async function updateGameName(
  id: number,
  name: string,
): Promise<{ game: { id: number; name: string } }> {
  const data = await apiClient.patch<{ game: { id: number; name: string } }>(
    `/games/${id}`,
    { name },
  );
  return data;
}

export async function deleteGame(id: number): Promise<void> {
  await apiClient.delete(`/games/${id}`);
}

export async function saveTurnProgress(
  gameId: number,
  payload: InProgressTurnPayload,
): Promise<void> {
  await apiClient.post(`/games/${gameId}/turn/save`, {
    in_progress_actions: {
      partial_state_json: payload.partialStateJson,
      queued_orders: payload.queuedOrders ?? [],
    },
  });
}

export async function submitTurn(
  gameId: number,
  payload: SubmitTurnPayload,
): Promise<void> {
  await apiClient.post(`/games/${gameId}/turn/submit`, {
    actions: payload.actions,
    resulting_state: payload.resultingState,
    turn_number: payload.turnNumber,
    round_number: payload.roundNumber,
    events: payload.events ?? [],
  });
}

export async function forfeitGame(id: number): Promise<void> {
  await apiClient.post(`/games/${id}/forfeit`);
}

export async function rejoinGame(id: number): Promise<void> {
  await apiClient.post(`/games/${id}/rejoin`);
}

export async function endGame(id: number): Promise<void> {
  await apiClient.post(`/games/${id}/end`);
}

export async function listInvites(): Promise<ApiInvite[]> {
  const data = await apiClient.get<InvitesListResponse>('/invites');
  return data.invites.map(mapInvite);
}

export async function acceptInvite(
  inviteId: number,
): Promise<{ gameStarted: boolean }> {
  const data = await apiClient.post<AcceptInviteResponse>(
    `/invites/${inviteId}/accept`,
  );
  return { gameStarted: data.game_started };
}

export async function declineInvite(inviteId: number): Promise<void> {
  await apiClient.post(`/invites/${inviteId}/decline`);
}

export async function getMessages(gameId: number): Promise<GetMessagesResponse> {
  const data = await apiClient.get<{
    messages: GameMessage[];
    can_send?: boolean;
    cannot_send_reason?: string | null;
  }>(`/games/${gameId}/messages`);
  return {
    messages: data.messages,
    canSend: data.can_send !== false,
    cannotSendReason: data.cannot_send_reason ?? null,
  };
}

export async function sendMessage(
  gameId: number,
  content: string,
): Promise<SendMessageResponse> {
  return apiClient.post<SendMessageResponse>(`/games/${gameId}/messages`, {
    content,
  });
}

export async function reportMessage(gameId: number, messageId: number): Promise<void> {
  await apiClient.post(`/games/${gameId}/messages/${messageId}/report`);
}
