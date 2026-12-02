import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { applyAppBadge } from '../services/appBadge';
import { subscribeHomeRefresh } from '../services/homeRefreshEvents';
import { showAlert, showConfirm } from '../utils/webAlert';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { RootStackParamList } from '../../App';
import { APP_NAME_UPPER, DEFAULT_PLAYER_NAME } from '../constants/app';
import { GALAXY_SHAPES, isGalaxyShape, isTotalAnnihilation, type FlexibleMovementMode, type GalaxyShape, type GameType, type MapSize, type PlanetMultiplierMode, type VisibilityMode } from '../game/types';
import { getFriendRequests, getFriends, type Friend } from '../services/friendsService';
import { ConversationModal } from '../components/ConversationModal';
import { EditGameNameModal } from '../components/EditGameNameModal';
import { GalaxyShapePreview } from '../components/GalaxyShapePreview';
import { ApiError } from '../services/apiClient';
import {
  acceptInvite,
  canDeleteAsyncGame,
  createGame,
  declineInvite,
  deleteGame as deleteApiGame,
  forfeitGame,
  getGame,
  isCurrentUserGameCreator,
  listGames,
  listInvites,
  listOpenGames,
  rejoinGame,
  updateGameName,
  type ApiGame,
  type ApiInvite,
} from '../services/gamesService';
import {
  buildPlayAgainSlots,
  canForfeitAsyncGame,
  resolveGalaxyShape,
  resolveMapSize,
  resolveFlexibleMovement,
  resolveGameType,
  resolvePlanetMultipliers,
  resolveVisibility,
} from '../services/playAgain';
import { useAuthStore } from '../store/authStore';
import { isLocalDevEnvironment } from '../game/debugSplitMap';
import { generateInitialGameState, useGameStore, type GameConfig, type GameRecord, type PlayerSlot } from '../store/gameStore';

const MAP_SIZE_CONFIG = {
  small: { base: 20, perExtra: 10 },
  medium: { base: 30, perExtra: 15 },
  large: { base: 35, perExtra: 25 },
} as const;

function computeMapDimensions(mapSize: MapSize, playerCount: number) {
  const { base, perExtra } = MAP_SIZE_CONFIG[mapSize];
  const planetCount = base + (playerCount - 2) * perExtra;
  const gridSide = Math.ceil(Math.sqrt(planetCount * 90));
  return { planetCount, width: gridSide, height: gridSide };
}

const MAP_SIZE_LABELS: Record<MapSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

type GalaxyShapeChoice = GalaxyShape | 'random';

const GALAXY_SHAPE_LABELS: Record<GalaxyShape, string> = {
  scattered: 'Scattered',
  dense_core: 'Dense Core',
  ring: 'Ring',
  cluster: 'Cluster',
  spiral: 'Spiral',
  crescent: 'Crescent',
  binary: 'Binary',
  halo: 'Halo',
  broken_ring: 'Broken Ring',
  crossroads: 'Crossroads',
  clover: 'Clover',
  barred: 'Barred',
  hourglass: 'Hourglass',
  lanes: 'Lanes',
  asterisk: 'Asterisk',
};

const MAP_TYPE_OPTIONS: GalaxyShapeChoice[] = ['random', ...GALAXY_SHAPES];

const MAP_TYPE_FIELD_HEIGHT = 48;

const MAP_TYPE_SELECT_STYLE = {
  width: '100%',
  height: MAP_TYPE_FIELD_HEIGHT,
  boxSizing: 'border-box' as const,
  appearance: 'none' as const,
  WebkitAppearance: 'none' as const,
  MozAppearance: 'none' as const,
  backgroundColor: '#faf7f4',
  border: '1px solid #ccc4b8',
  borderRadius: 8,
  color: '#1c1c2e',
  fontSize: 16,
  lineHeight: `${MAP_TYPE_FIELD_HEIGHT}px`,
  padding: '0 36px 0 14px',
  letterSpacing: 0.5,
  fontFamily: 'inherit',
  cursor: 'pointer',
};

function formatAiCountLabel(aiCount: number): string | null {
  if (aiCount <= 0) {
    return null;
  }
  return aiCount === 1 ? '1AI' : `${aiCount}AIs`;
}

function buildDefaultGameName(
  slots: PlayerSlot[],
  options: { seatCounts: boolean },
): string {
  const aiLabel = formatAiCountLabel(slots.filter((slot) => slot.type === 'ai').length);

  if (options.seatCounts) {
    const humanCount = slots.filter((slot) => slot.type === 'human').length;
    const usersLabel = humanCount === 1 ? '1 User' : `${humanCount} Users`;
    const name = aiLabel ? `${usersLabel} v ${aiLabel}` : usersLabel;
    return name.slice(0, 100);
  }

  const humanNames = slots.flatMap((slot, index) => {
    if (slot.type !== 'human') {
      return [];
    }
    const trimmed = (slot.name ?? '').trim();
    if (trimmed.length > 0) {
      return [trimmed];
    }
    return index === 0 ? [DEFAULT_PLAYER_NAME] : [];
  });
  const parts = aiLabel ? [...humanNames, aiLabel] : humanNames;
  const name = parts.join(' v ');
  return (name.length > 0 ? name : 'Campaign').slice(0, 100);
}

function resolveCampaignName(
  rawName: string,
  slots: PlayerSlot[],
  seatCounts: boolean,
): string {
  const trimmed = rawName.trim();
  if (trimmed.length > 0) {
    return trimmed.slice(0, 100);
  }
  return buildDefaultGameName(slots, { seatCounts });
}

function isPendingOpenLobby(game: ApiGame): boolean {
  return game.status === 'waiting_for_players' && game.isOpenLobby === true;
}

function isSoloGame(record: GameRecord): boolean {
  if (record.asyncGameId != null) return false;
  return record.config.playerSlots.slice(1).every((slot) => slot.type === 'ai');
}

/** Turn-gating on the lobby applies only to online async games, not pass-and-play. */
function isAsyncMultiplayerApiGame(game: ApiGame): boolean {
  return game.playMode === 'async_multiplayer';
}

function createDefaultPlayerSlots(slot0Name: string): PlayerSlot[] {
  return [
    { type: 'human', name: slot0Name },
    { type: 'ai', difficulty: 'hard' },
  ];
}

const BG_COLOR = '#f5f0eb';

const COLORS = {
  background: '#f5f0eb',
  text: '#1c1c2e',
  textMuted: '#6a6880',
  accent: '#4060c8',
  accentDim: '#e2e8f8',
  panel: '#faf7f4',
  border: '#ccc4b8',
};

type HomeNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Home'>;

const ALERT_STATE_SORT_PRIORITY: Record<ApiGame['alertState'], number> = {
  in_progress: 0,
  your_turn: 1,
  waiting: 2,
  finished: 3,
  waiting_for_players: 4,
};

type FinishedOutcome = 'victory' | 'defeat' | 'unknown';

function sortAsyncGamesByAlertPriority(games: ApiGame[]): ApiGame[] {
  return [...games].sort(
    (a, b) =>
      ALERT_STATE_SORT_PRIORITY[a.alertState] -
      ALERT_STATE_SORT_PRIORITY[b.alertState],
  );
}

function getFinishedOutcome(
  game: ApiGame,
  userId: number | undefined,
  username: string | undefined,
): FinishedOutcome {
  const nonAiPlayers = game.players.filter((player) => !player.isAi);
  const userPlayer =
    (userId != null
      ? nonAiPlayers.find((player) => player.userId === userId)
      : undefined) ??
    (username != null && username !== ''
      ? nonAiPlayers.find((player) => player.inGameName === username)
      : undefined);

  if (userPlayer == null) {
    return 'unknown';
  }

  // For active games, the player may already be eliminated even while the game
  // continues among the remaining players — show their card as a defeat.
  if (userPlayer.isEliminated) {
    return 'defeat';
  }

  if (game.alertState !== 'finished' && game.status !== 'finished') {
    return 'unknown';
  }

  const nonEliminatedNonAi = nonAiPlayers.filter((player) => !player.isEliminated);
  if (nonEliminatedNonAi.length === 1 && nonEliminatedNonAi[0] === userPlayer) {
    return 'victory';
  }

  if (nonEliminatedNonAi.length === 1) {
    return 'defeat';
  }

  return 'unknown';
}

function isLocalPlayerForfeited(
  game: ApiGame,
  userId: number | undefined,
  username: string | undefined,
): boolean {
  if (game.status !== 'in_progress') {
    return false;
  }
  if (userId != null) {
    const byId = game.players.find((player) => !player.isAi && player.userId === userId);
    if (byId != null) {
      return byId.isForfeited === true;
    }
  }
  if (username != null && username !== '') {
    const byName = game.players.find(
      (player) => !player.isAi && player.inGameName === username,
    );
    if (byName != null) {
      return byName.isForfeited === true;
    }
  }
  return false;
}

function AsyncGameCard({
  game,
  isLoading,
  anyCardLoading,
  currentUserId,
  currentUsername,
  finalBattleViewedByGameId,
  onPress,
  onOpenMenu,
}: {
  game: ApiGame;
  isLoading: boolean;
  anyCardLoading: boolean;
  currentUserId: number | undefined;
  currentUsername: string | undefined;
  finalBattleViewedByGameId: Record<string, boolean>;
  onPress: () => void;
  onOpenMenu: () => void;
}) {
  const playerNames = game.players.map((player) => player.inGameName).join(', ');
  const localPlayerForfeited = isLocalPlayerForfeited(
    game,
    currentUserId,
    currentUsername,
  );
  const isTappable =
    game.status === 'in_progress' &&
    !localPlayerForfeited &&
    (!isAsyncMultiplayerApiGame(game) || game.isMyTurn);
  const isEnterable =
    isTappable ||
    (game.status === 'finished' &&
      finalBattleViewedByGameId[String(game.id)] !== true);
  const isProminent =
    !localPlayerForfeited &&
    (game.alertState === 'your_turn' || game.alertState === 'in_progress');
  const prominentAccentColor =
    game.alertState === 'in_progress' ? '#e07820' : COLORS.accent;
  const finishedOutcome = getFinishedOutcome(game, currentUserId, currentUsername);

  let subtitle: string;
  if (game.status === 'waiting_for_players') {
    subtitle = 'Waiting for players...';
  } else if (game.status === 'finished') {
    subtitle = 'Finished';
  } else if (localPlayerForfeited) {
    subtitle = `AI commanding · Round ${game.roundNumber}`;
  } else {
    subtitle = `Round ${game.roundNumber} · ${game.currentPlayerName}'s turn`;
  }

  const cardStyle = [
    styles.gameCard,
    game.alertState === 'your_turn' && {
      borderLeftWidth: 6,
      borderLeftColor: COLORS.accent,
    },
    game.alertState === 'in_progress' && {
      borderLeftWidth: 6,
      borderLeftColor: prominentAccentColor,
    },
    !isProminent &&
      (game.alertState === 'waiting' || game.alertState === 'waiting_for_players') &&
      styles.gameCardMuted,
    finishedOutcome === 'victory' && styles.gameCardVictory,
    finishedOutcome === 'defeat' && styles.gameCardDefeat,
    !isTappable && finishedOutcome === 'unknown' && styles.gameCardDisabled,
    isLoading && styles.gameCardLoading,
  ];

  const badge = (() => {
    switch (game.alertState) {
      case 'your_turn':
        return null;
      case 'in_progress':
        return null;
      case 'waiting':
      case 'waiting_for_players':
        return null;
      case 'finished':
        if (finishedOutcome === 'victory' || finishedOutcome === 'defeat') {
          // Card background color conveys the outcome; no badge needed
          return null;
        }
        return (
          <View style={styles.asyncAlertBadgeFinished}>
            <Text style={styles.asyncAlertBadgeFinishedMutedText}>FINISHED</Text>
          </View>
        );
      default:
        return null;
    }
  })();

  const menuControl = (
    <Pressable
      style={({ pressed }) => [
        styles.gameCardMenuButton,
        pressed && styles.gameCardMenuButtonPressed,
      ]}
      onPress={(event) => {
        event.stopPropagation();
        onOpenMenu();
      }}
      disabled={anyCardLoading || isLoading}
      hitSlop={8}
      accessibilityLabel="Game actions"
    >
      <Text style={styles.gameCardMenuButtonText}>⋮</Text>
      {game.unreadMessageCount > 0 && (
        <View style={styles.chatUnreadBadge}>
          <Text style={styles.chatUnreadBadgeText}>
            {game.unreadMessageCount > 99 ? '99+' : game.unreadMessageCount}
          </Text>
        </View>
      )}
    </Pressable>
  );

  const content = (
    <View style={styles.asyncGameCardBody}>
      <View style={styles.asyncGameCardMain}>
        <Text style={styles.gameCardName}>{game.name}</Text>
        <Text style={styles.gameCardPlayers}>{playerNames}</Text>
        <Text
          style={[
            styles.asyncGameSubtitle,
            game.status === 'waiting_for_players' && styles.asyncGameSubtitleMuted,
          ]}
        >
          {subtitle}
        </Text>
        {isLoading && (
          <ActivityIndicator style={styles.asyncGameCardLoader} color={COLORS.accent} />
        )}
      </View>
      <View style={styles.asyncGameCardActions}>
        <View style={styles.asyncGameCardActionsTop}>
          {badge}
          {menuControl}
        </View>
      </View>
    </View>
  );

  if (!isEnterable) {
    return <View style={cardStyle}>{content}</View>;
  }

  return (
    <Pressable
      style={({ pressed }) => [
        ...cardStyle,
        pressed && !isLoading && styles.gameCardPressed,
      ]}
      onPress={onPress}
      disabled={isLoading || anyCardLoading}
    >
      {content}
    </Pressable>
  );
}

/** Local pass-and-play and solo campaigns — always tappable so the active player can resume. */
function GameCard({
  record,
  onPress,
  onOpenMenu,
}: {
  record: GameRecord;
  onPress: () => void;
  onOpenMenu: () => void;
}) {
  const { state } = record;
  const humanPlayer = state.players.find((p) => !p.isAI);
  const humanId = humanPlayer?.id;
  const isHumanTurn =
    humanId !== undefined && state.currentPlayerId === humanId && state.status === 'active';
  const currentPlayer = state.players.find((p) => p.id === state.currentPlayerId);
  const playerNames = state.players.map((p) => p.name).join(' · ');

  let outcomeLabel: string | null = null;
  if (state.status === 'finished' && humanId !== undefined) {
    outcomeLabel = state.winnerId === humanId ? 'VICTORY' : 'DEFEAT';
  }

  return (
    <Pressable
      style={({ pressed }) => [styles.gameCard, pressed && styles.gameCardPressed]}
      onPress={onPress}
    >
      <View style={styles.asyncGameCardBody}>
        <View style={styles.asyncGameCardMain}>
          <Text style={styles.gameCardName}>{record.name}</Text>
          <Text style={styles.gameCardPlayers}>{playerNames}</Text>
          <View style={styles.gameCardFooter}>
            {state.status === 'active' && currentPlayer !== undefined && (
              <Text style={styles.gameCardTurn}>
                {currentPlayer.name}
                {isHumanTurn && <Text style={styles.yourTurnBadge}> · YOUR TURN</Text>}
              </Text>
            )}
            {outcomeLabel !== null && (
              <Text style={styles.gameCardOutcome}>{outcomeLabel}</Text>
            )}
          </View>
        </View>
        <View style={styles.asyncGameCardActions}>
          <Pressable
            style={({ pressed }) => [
              styles.gameCardMenuButton,
              pressed && styles.gameCardMenuButtonPressed,
            ]}
            onPress={(event) => {
              event.stopPropagation();
              onOpenMenu();
            }}
            hitSlop={8}
            accessibilityLabel="Game actions"
          >
            <Text style={styles.gameCardMenuButtonText}>⋮</Text>
          </Pressable>
        </View>
      </View>
    </Pressable>
  );
}

export default function HomeScreen() {
  const navigation = useNavigation<HomeNavigationProp>();
  const { currentUser } = useAuthStore();
  const games = useGameStore((s) => s.games);
  const _hasHydrated = useGameStore((s) => s._hasHydrated);
  const startNewGame = useGameStore((s) => s.startNewGame);
  const startDebugSplitMapGame = useGameStore((s) => s.startDebugSplitMapGame);
  const aiObserverMode = useGameStore((s) => s.aiObserverMode);
  const setAiObserverMode = useGameStore((s) => s.setAiObserverMode);
  const loadGame = useGameStore((s) => s.loadGame);
  const loadAsyncGame = useGameStore((s) => s.loadAsyncGame);
  const finalBattleViewedByGameId = useGameStore((s) => s.finalBattleViewedByGameId);
  const deleteLocalGame = useGameStore((s) => s.deleteGame);
  const setNotificationBadgeCount = useGameStore((s) => s.setNotificationBadgeCount);
  const forfeitCurrentPlayer = useGameStore((s) => s.forfeitCurrentPlayer);
  const isResolvingAiTurns = useGameStore((s) => s.isResolvingAiTurns);
  const isSubmittingTurn = useGameStore((s) => s.isSubmittingTurn);
  const clearReturnHome = useGameStore((s) => s.clearReturnHome);

  const localGames = useMemo(
    () => games.filter((record) => record.asyncGameId == null),
    [games],
  );

  const soloGames = useMemo(
    () => localGames.filter(isSoloGame),
    [localGames],
  );

  const passAndPlayGames = useMemo(
    () => localGames.filter((record) => !isSoloGame(record)),
    [localGames],
  );

  const [isCreating, setIsCreating] = useState(false);
  const [playerSlots, setPlayerSlots] = useState<PlayerSlot[]>(() =>
    createDefaultPlayerSlots(currentUser?.username ?? DEFAULT_PLAYER_NAME),
  );
  const [playMode, setPlayMode] = useState<'passAndPlay' | 'asyncMultiplayer'>('asyncMultiplayer');
  const [fillMode, setFillMode] = useState<'invite' | 'open'>('invite');
  const usesOpenLobbyName = playMode === 'asyncMultiplayer' && fillMode === 'open';
  const [gameName, setGameName] = useState(() =>
    buildDefaultGameName(createDefaultPlayerSlots(currentUser?.username ?? DEFAULT_PLAYER_NAME), {
      seatCounts: false,
    }),
  );
  const [gameNameDirty, setGameNameDirty] = useState(false);
  const [mapSize, setMapSize] = useState<MapSize>('medium');
  const [galaxyShapeChoice, setGalaxyShapeChoice] = useState<GalaxyShapeChoice>('random');
  const [visibility, setVisibility] = useState<VisibilityMode>('fog');
  const [planetMultipliers, setPlanetMultipliers] = useState<PlanetMultiplierMode>('on');
  const [flexibleMovement, setFlexibleMovement] = useState<FlexibleMovementMode>('on');
  const [gameType, setGameType] = useState<GameType>('classic');
  const [settingHelp, setSettingHelp] = useState<'visibility' | 'multipliers' | 'movement' | null>(null);
  const [pendingRequestCount, setPendingRequestCount] = useState(0);
  const [openGameCount, setOpenGameCount] = useState(0);
  const [pendingLobbyCount, setPendingLobbyCount] = useState(0);
  const [invites, setInvites] = useState<ApiInvite[]>([]);
  const [inviteLoadingId, setInviteLoadingId] = useState<number | null>(null);
  const [asyncGames, setAsyncGames] = useState<ApiGame[]>([]);
  const messageReadGeneration = useRef(new Map<number, number>());
  const messageReadClock = useRef(0);
  const [asyncGamesLoading, setAsyncGamesLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadingGameId, setLoadingGameId] = useState<number | null>(null);
  const [deletingGameId, setDeletingGameId] = useState<number | null>(null);
  const [rejoiningGameId, setRejoiningGameId] = useState<number | null>(null);
  const [forfeitingGameId, setForfeitingGameId] = useState<number | null>(null);
  const [cardMenu, setCardMenu] = useState<
    { kind: 'async'; id: number } | { kind: 'local'; id: string } | null
  >(null);
  /** Games created this session when the list API omits creator fields. */
  const [sessionCreatedGameIds, setSessionCreatedGameIds] = useState<Set<number>>(
    () => new Set(),
  );
  const isFirstAsyncGamesLoad = useRef(true);
  const friendsRequestIdRef = useRef(0);
  const [friendPickerSlotIndex, setFriendPickerSlotIndex] = useState<number | null>(null);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [friendsLoading, setFriendsLoading] = useState(false);

  const sortedAsyncGames = useMemo(
    () =>
      sortAsyncGamesByAlertPriority(
        asyncGames.filter((game) => !isPendingOpenLobby(game)),
      ),
    [asyncGames],
  );
  const findGameBadgeCount = openGameCount + pendingLobbyCount;

  const refreshFriends = useCallback(async () => {
    const requestId = ++friendsRequestIdRef.current;
    setFriendsLoading(true);
    try {
      const list = await getFriends();
      if (requestId !== friendsRequestIdRef.current) {
        return;
      }
      setFriends(list);
    } catch {
      // Keep the last successful list so a failed refresh does not empty the picker.
    } finally {
      if (requestId === friendsRequestIdRef.current) {
        setFriendsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (playMode !== 'asyncMultiplayer') {
      setFriendPickerSlotIndex(null);
      return;
    }

    void refreshFriends();
  }, [playMode, refreshFriends]);

  const openFriendPicker = (index: number) => {
    setFriendPickerSlotIndex(index);
    void refreshFriends();
  };

  useEffect(() => {
    if (gameNameDirty) {
      return;
    }
    setGameName(buildDefaultGameName(playerSlots, { seatCounts: usesOpenLobbyName }));
  }, [playerSlots, usesOpenLobbyName, gameNameDirty]);

  const refreshAsyncGames = useCallback(async (): Promise<ApiGame[] | null> => {
    const isFirstLoad = isFirstAsyncGamesLoad.current;
    if (isFirstLoad) {
      setAsyncGamesLoading(true);
    }

    const readGenerationAtStart = new Map(messageReadGeneration.current);
    try {
      const list = await listGames();
      const userId = useAuthStore.getState().currentUser?.id;
      const mapped = list.map((game) => {
        const withCreator =
          sessionCreatedGameIds.has(game.id) && userId != null
            ? {
                ...game,
                createdByUserId: game.createdByUserId ?? userId,
                isCreator: game.isCreator ?? true,
              }
            : game;
        const readAt = messageReadGeneration.current.get(game.id);
        const readAtStart = readGenerationAtStart.get(game.id);
        if (readAt !== undefined && readAt !== readAtStart) {
          return { ...withCreator, unreadMessageCount: 0 };
        }
        return withCreator;
      });
      setAsyncGames(mapped);
      return mapped;
    } catch {
      if (isFirstLoad) {
        setAsyncGames([]);
      }
      return null;
    } finally {
      if (isFirstLoad) {
        setAsyncGamesLoading(false);
        isFirstAsyncGamesLoad.current = false;
      }
    }
  }, [sessionCreatedGameIds]);

  const markGameMessagesRead = useCallback((gameId: number) => {
    messageReadClock.current += 1;
    messageReadGeneration.current.set(gameId, messageReadClock.current);
    setAsyncGames((prev) =>
      prev.map((game) =>
        game.id === gameId ? { ...game, unreadMessageCount: 0 } : game,
      ),
    );
  }, []);

  // Keep refs for fallback values so refreshOnFocus doesn't need them in its
  // dependency array (which would cause useFocusEffect to re-run on every
  // refresh, creating an infinite loop).
  const pendingRequestCountRef = useRef(pendingRequestCount);
  pendingRequestCountRef.current = pendingRequestCount;
  const invitesRef = useRef(invites);
  invitesRef.current = invites;

  const badgeRefreshGeneration = useRef(0);

  const refreshOnFocus = useCallback(
    (options?: { showLoading?: boolean }) => {
      const showLoading = options?.showLoading ?? false;
      const generation = badgeRefreshGeneration.current + 1;
      badgeRefreshGeneration.current = generation;

      void (async () => {
        if (showLoading) {
          setIsRefreshing(true);
        }

        try {
          const gamesResult = await refreshAsyncGames();

          const [requestsResult, invitesResult, openResult] = await Promise.all([
            getFriendRequests().catch(() => null),
            listInvites().catch(() => null),
            listOpenGames().catch(() => null),
          ]);

          if (generation !== badgeRefreshGeneration.current) return;

          if (requestsResult !== null) {
            setPendingRequestCount(requestsResult.length);
          }
          if (invitesResult !== null) {
            setInvites(invitesResult);
          }
          if (openResult !== null) {
            setOpenGameCount(openResult.count);
          }

          if (gamesResult === null) return;

          const myTurnCount = gamesResult.filter((g) => g.isMyTurn).length;
          const friendCount =
            requestsResult !== null ? requestsResult.length : pendingRequestCountRef.current;
          const inviteCount =
            invitesResult !== null ? invitesResult.length : invitesRef.current.length;
          const badgeCount = friendCount + inviteCount + myTurnCount;
          setPendingLobbyCount(gamesResult.filter(isPendingOpenLobby).length);
          setNotificationBadgeCount(badgeCount);
          // Publish even when the number is unchanged so the service worker
          // stores it and the next background push adds one on top.
          applyAppBadge(badgeCount);
        } finally {
          if (showLoading && generation === badgeRefreshGeneration.current) {
            setIsRefreshing(false);
          }
        }
      })();
    },
    [refreshAsyncGames, setNotificationBadgeCount],
  );

  const handleManualRefresh = useCallback(() => {
    refreshOnFocus({ showLoading: true });
  }, [refreshOnFocus]);

  // Stay subscribed after leaving the command center. A push that arrives
  // during a game, including the back-to-back turn screen, still has to
  // refresh the icon badge.
  useEffect(() => subscribeHomeRefresh(refreshOnFocus), [refreshOnFocus]);

  useFocusEffect(
    useCallback(() => {
      refreshOnFocus();

      const intervalId = setInterval(() => {
        refreshOnFocus();
      }, 60_000);

      const appStateSubscription = AppState.addEventListener('change', (nextState) => {
        if (nextState === 'active') {
          refreshOnFocus();
        }
      });

      return () => {
        clearInterval(intervalId);
        appStateSubscription.remove();
      };
    }, [refreshOnFocus]),
  );

  const addPlayerSlot = () => {
    setPlayerSlots((prev) =>
      prev.length >= 8 ? prev : [...prev, { type: 'ai', difficulty: 'hard' }],
    );
  };

  const removeLastSlot = () => {
    setPlayerSlots((prev) => (prev.length <= 2 ? prev : prev.slice(0, -1)));
  };

  const setSlotType = (index: number, type: 'human' | 'ai') => {
    setPlayerSlots((prev) =>
      prev.map((slot, i) => {
        if (i !== index) return slot;
        if (type === 'human') {
          return { type: 'human', name: slot.name };
        }
        return { type: 'ai', difficulty: 'hard' };
      }),
    );
  };

  const selectFillMode = (next: 'invite' | 'open') => {
    setFillMode(next);
    setFriendPickerSlotIndex(null);
    setPlayerSlots((prev) =>
      prev.map((slot, i) => {
        if (i === 0 || slot.type === 'ai') {
          return slot;
        }
        return { type: 'human', name: next === 'invite' ? '' : undefined, userId: undefined };
      }),
    );
  };

  const setSlotName = (index: number, name: string) => {
    setPlayerSlots((prev) =>
      prev.map((slot, i) =>
        i === index && slot.type === 'human' ? { ...slot, name } : slot,
      ),
    );
  };

  const selectFriendForSlot = (index: number, friend: Friend) => {
    setPlayerSlots((prev) =>
      prev.map((slot, i) =>
        i === index && slot.type === 'human'
          ? { ...slot, name: friend.user.username, userId: friend.user.id }
          : slot,
      ),
    );
    setFriendPickerSlotIndex(null);
  };

  const clearSlotFriend = (index: number) => {
    setPlayerSlots((prev) =>
      prev.map((slot, i) =>
        i === index && slot.type === 'human'
          ? { ...slot, name: '', userId: undefined }
          : slot,
      ),
    );
  };

  const [isLaunching, setIsLaunching] = useState(false);
  const [homeMenuVisible, setHomeMenuVisible] = useState(false);
  const [editingGameId, setEditingGameId] = useState<number | null>(null);
  const [selectedChatGameId, setSelectedChatGameId] = useState<number | null>(null);

  const selectedChatGame = useMemo(
    () => asyncGames.find((game) => game.id === selectedChatGameId) ?? null,
    [asyncGames, selectedChatGameId],
  );
  const openAsyncMenuGame = useMemo(
    () =>
      cardMenu?.kind === 'async'
        ? (asyncGames.find((game) => game.id === cardMenu.id) ?? null)
        : null,
    [asyncGames, cardMenu],
  );
  const openLocalMenuRecord = useMemo(
    () =>
      cardMenu?.kind === 'local'
        ? (localGames.find((record) => record.id === cardMenu.id) ?? null)
        : null,
    [localGames, cardMenu],
  );
  const [editingGameName, setEditingGameName] = useState('');
  const [isEditingGame, setIsEditingGame] = useState(false);

  const handleLogout = () => {
    showConfirm('Log out?', 'You will need to sign in again to continue.', () => {
      void useAuthStore.getState().logout();
    });
  };

  const renderHomeMenuDropdown = () => (
    <Modal
      visible={homeMenuVisible}
      transparent
      animationType="fade"
      onRequestClose={() => setHomeMenuVisible(false)}
    >
      <Pressable
        style={styles.homeMenuModalBackdrop}
        onPress={() => setHomeMenuVisible(false)}
      >
        <Pressable style={styles.homeMenuDropdown} onPress={() => {}}>
          <Pressable
            style={({ pressed }) => [
              styles.homeMenuItem,
              pressed && styles.homeMenuItemPressed,
            ]}
            onPress={() => {
              setHomeMenuVisible(false);
              navigation.navigate('Friends');
            }}
          >
            <Text style={styles.homeMenuItemText}>👥 Friends</Text>
            {pendingRequestCount > 0 && (
              <View style={styles.homeMenuBadge}>
                <Text style={styles.homeMenuBadgeText}>
                  {pendingRequestCount > 9 ? '9+' : pendingRequestCount}
                </Text>
              </View>
            )}
          </Pressable>
          <View style={styles.homeMenuDivider} />
          <Pressable
            style={({ pressed }) => [
              styles.homeMenuItem,
              pressed && styles.homeMenuItemPressed,
            ]}
            onPress={() => {
              setHomeMenuVisible(false);
              navigation.navigate('Rules');
            }}
          >
            <Text style={styles.homeMenuItemText}>📖 Rules</Text>
          </Pressable>
          <View style={styles.homeMenuDivider} />
          <Pressable
            style={({ pressed }) => [
              styles.homeMenuItem,
              pressed && styles.homeMenuItemPressed,
            ]}
            onPress={() => {
              setHomeMenuVisible(false);
              navigation.navigate('Settings');
            }}
          >
            <Text style={styles.homeMenuItemText}>⚙️ Settings</Text>
          </Pressable>
          <View style={styles.homeMenuDivider} />
          <Pressable
            style={({ pressed }) => [
              styles.homeMenuItem,
              pressed && styles.homeMenuItemPressed,
            ]}
            onPress={() => {
              setHomeMenuVisible(false);
              handleLogout();
            }}
          >
            <Text style={styles.homeMenuItemText}>Log out</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );

  const renderCardAction = (
    label: string,
    onPress: () => void,
    options?: { danger?: boolean; badge?: string },
  ) => (
    <Pressable
      style={({ pressed }) => [
        styles.homeMenuItem,
        pressed && styles.homeMenuItemPressed,
      ]}
      onPress={onPress}
    >
      <Text
        style={[
          styles.homeMenuItemText,
          options?.danger === true && styles.gameCardMenuDangerText,
        ]}
      >
        {label}
      </Text>
      {options?.badge != null && (
        <View style={styles.homeMenuBadge}>
          <Text style={styles.homeMenuBadgeText}>{options.badge}</Text>
        </View>
      )}
    </Pressable>
  );

  const renderGameCardMenu = () => {
    const asyncGame = openAsyncMenuGame;
    const localRecord = openLocalMenuRecord;
    const visible = asyncGame != null || localRecord != null;
    const isCreator =
      asyncGame != null &&
      isCurrentUserGameCreator(asyncGame, currentUser?.id, currentUser?.username);
    const canDelete =
      asyncGame != null &&
      canDeleteAsyncGame(asyncGame, currentUser?.id, currentUser?.username);
    const localForfeited =
      asyncGame != null &&
      isLocalPlayerForfeited(asyncGame, currentUser?.id, currentUser?.username);
    const canForfeit =
      asyncGame != null &&
      canForfeitAsyncGame(asyncGame, currentUser?.id, currentUser?.username);
    const unread =
      asyncGame != null && asyncGame.unreadMessageCount > 0
        ? asyncGame.unreadMessageCount > 99
          ? '99+'
          : String(asyncGame.unreadMessageCount)
        : undefined;

    return (
      <Modal
        visible={visible}
        transparent
        animationType="fade"
        onRequestClose={() => setCardMenu(null)}
      >
        <Pressable
          style={styles.cardMenuModalBackdrop}
          onPress={() => setCardMenu(null)}
        >
          <Pressable style={styles.homeMenuDropdown} onPress={() => {}}>
            {asyncGame != null && (
              <>
                {renderCardAction(
                  'Chat',
                  () => {
                    setCardMenu(null);
                    setSelectedChatGameId(asyncGame.id);
                  },
                  unread != null ? { badge: unread } : undefined,
                )}
                {isCreator && (
                  <>
                    <View style={styles.homeMenuDivider} />
                    {renderCardAction('Edit', () => handleEditAsyncGame(asyncGame))}
                  </>
                )}
                <View style={styles.homeMenuDivider} />
                {renderCardAction('Play Again', () => handlePlayAgainAsync(asyncGame))}
                {localForfeited && (
                  <>
                    <View style={styles.homeMenuDivider} />
                    {renderCardAction('Rejoin', () => handleRejoinAsyncGame(asyncGame))}
                  </>
                )}
                {canForfeit && (
                  <>
                    <View style={styles.homeMenuDivider} />
                    {renderCardAction(
                      'Forfeit',
                      () => handleForfeitAsyncGame(asyncGame),
                      { danger: true },
                    )}
                  </>
                )}
                {canDelete && (
                  <>
                    <View style={styles.homeMenuDivider} />
                    {renderCardAction(
                      deletingGameId === asyncGame.id ? 'Deleting…' : 'Delete',
                      () => handleDeleteAsyncGame(asyncGame),
                      { danger: true },
                    )}
                  </>
                )}
              </>
            )}
            {localRecord != null && (
              <>
                {renderCardAction('Play Again', () => handlePlayAgainLocal(localRecord))}
                <View style={styles.homeMenuDivider} />
                {renderCardAction(
                  'Delete',
                  () => handleDeleteLocalGame(localRecord),
                  { danger: true },
                )}
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    );
  };

  const launchCampaign = (
    campaignName: string,
    slots: PlayerSlot[],
    size: MapSize,
    mode: 'passAndPlay' | 'asyncMultiplayer',
    lobbyFill: 'invite' | 'open' = 'invite',
    galaxyShape?: GalaxyShape,
    visibilityMode: VisibilityMode = 'fog',
    multiplierMode: PlanetMultiplierMode = 'on',
    movementMode: FlexibleMovementMode = 'on',
    rulesMode: GameType = 'classic',
  ) => {
    const { width, height, planetCount } = computeMapDimensions(size, slots.length);
    const playerName = (slots[0]?.name ?? '').trim() || DEFAULT_PLAYER_NAME;
    const mapConfig = {
      mapSize: size,
      mapWidth: width,
      mapHeight: height,
      planetCount,
      visibility: isTotalAnnihilation(rulesMode) ? 'fog' : visibilityMode,
      planetMultipliers: multiplierMode,
      flexibleMovement: isTotalAnnihilation(rulesMode) ? 'on' : movementMode,
      gameType: rulesMode,
      ...(galaxyShape != null ? { galaxyShape } : {}),
    };

    if (mode === 'passAndPlay') {
      startNewGame({
        playerName,
        gameName: campaignName,
        playerSlots: slots,
        ...mapConfig,
        playMode: mode,
      });
      navigation.navigate('Game');
      return;
    }

    const allOpponentsAreAI = slots.slice(1).every((slot) => slot.type === 'ai');
    if (allOpponentsAreAI) {
      startNewGame({
        playerName,
        gameName: campaignName,
        playerSlots: slots,
        ...mapConfig,
        playMode: 'passAndPlay',
      });
      navigation.navigate('Game');
      return;
    }

    const isOpenLobby =
      mode === 'asyncMultiplayer' &&
      lobbyFill === 'open' &&
      slots.slice(1).some((slot) => slot.type === 'human');

    if (isOpenLobby) {
      const seed = Date.now();
      setIsLaunching(true);
      void (async () => {
        try {
          await createGame({
            name: campaignName,
            playMode: 'async_multiplayer',
            mapConfig: { ...mapConfig, seed },
            playerSlots: slots.map((slot, index) => ({
              type: slot.type,
              userId: null,
              name:
                (slot.name ?? '').trim() ||
                (slot.type === 'ai' ? 'AI' : index === 0 ? playerName : 'Open'),
              ...(slot.type === 'ai' ? { difficulty: 'hard' } : {}),
            })),
          });
          setIsLaunching(false);
          setIsCreating(false);
          navigation.navigate('FindGame', { tab: 'pending' });
        } catch {
          setIsLaunching(false);
          showAlert('Error', 'Could not create lobby. Check your connection and try again.');
        }
      })();
      return;
    }

    const seed = Date.now();
    const config: GameConfig = {
      playerName,
      playerSlots: slots,
      ...mapConfig,
      playMode: 'asyncMultiplayer',
    };
    const initialState = generateInitialGameState(config, seed);

    setIsLaunching(true);
    void (async () => {
      try {
        const response = await createGame({
          name: campaignName,
          playMode: 'async_multiplayer',
          mapConfig: { ...mapConfig, seed },
          playerSlots: slots.map((slot) => ({
            type: slot.type,
            userId: slot.userId ?? null,
            name: (slot.name ?? '').trim() || (slot.type === 'ai' ? 'AI' : 'Player'),
            ...(slot.type === 'ai' ? { difficulty: 'hard' } : {}),
          })),
          stateJson: JSON.stringify(initialState),
        });
        setSessionCreatedGameIds((prev) => new Set(prev).add(response.game.id));
        loadAsyncGame({
          ...response.game,
          stateJson: response.stateJson,
          inProgressActions: null,
          latestEvents: [],
        });
        setIsLaunching(false);
        setIsCreating(false);
        navigation.navigate('Game');
      } catch (err) {
        setIsLaunching(false);
        const message =
          err instanceof ApiError
            ? err.message
            : 'Could not create game. Check your connection and try again.';
        showAlert('Error', message);
      }
    })();
  };

  const handleLaunch = () => {
    const campaignName = resolveCampaignName(gameName, playerSlots, usesOpenLobbyName);
    const galaxyShape =
      galaxyShapeChoice === 'random' ? undefined : galaxyShapeChoice;
    launchCampaign(
      campaignName,
      playerSlots,
      mapSize,
      playMode,
      fillMode,
      galaxyShape,
      visibility,
      planetMultipliers,
      flexibleMovement,
      gameType,
    );
  };

  const handleResume = (id: string) => {
    loadGame(id);
    navigation.navigate('Game');
  };

  const handleDeleteLocalGame = (record: GameRecord) => {
    setCardMenu(null);
    showConfirm(
      'Delete Game',
      'Are you sure you want to delete this game? This cannot be undone.',
      () => deleteLocalGame(record.id),
    );
  };

  const handlePlayAgainLocal = (record: GameRecord) => {
    setCardMenu(null);
    showConfirm(
      'Play again?',
      'Start a new game with the same players, map size, name, map type, game type, visibility, multipliers, and movement. The map will be randomized.',
      () => {
        const size = record.config.mapSize;
        const slots = record.config.playerSlots;
        const { width, height, planetCount } = computeMapDimensions(size, slots.length);
        startNewGame({
          playerName:
            (slots[0]?.name ?? record.config.playerName ?? '').trim() ||
            DEFAULT_PLAYER_NAME,
          gameName: record.name,
          playerSlots: slots,
          mapSize: size,
          mapWidth: width,
          mapHeight: height,
          planetCount,
          galaxyShape: record.config.galaxyShape,
          visibility: resolveVisibility(record.config.visibility ?? record.state.visibility),
          planetMultipliers: resolvePlanetMultipliers(
            record.config.planetMultipliers ?? record.state.planetMultipliers,
          ),
          gameType: resolveGameType(record.config.gameType ?? record.state.gameType),
          flexibleMovement: resolveFlexibleMovement(
            record.config.flexibleMovement ?? record.state.flexibleMovement,
            record.config.gameType ?? record.state.gameType,
          ),
          playMode: record.config.playMode,
        });
        navigation.navigate('Game');
      },
    );
  };

  const handlePlayAgainAsync = (game: ApiGame) => {
    setCardMenu(null);
    if (currentUser == null) {
      showAlert('Error', 'You need to be signed in to play again.');
      return;
    }
    showConfirm(
      'Play again?',
      'Start a new game with the same players, map size, name, map type, game type, visibility, multipliers, and movement. The map will be randomized.',
      () => {
        const built = buildPlayAgainSlots(game, currentUser);
        if ('error' in built) {
          showAlert('Cannot play again', built.error);
          return;
        }
        const size = resolveMapSize(game.mapConfig?.mapSize);
        const galaxyShape = resolveGalaxyShape(game.mapConfig?.galaxyShape);
        const visibilityMode = resolveVisibility(game.mapConfig?.visibility);
        const multiplierMode = resolvePlanetMultipliers(game.mapConfig?.planetMultipliers);
        const rulesMode = resolveGameType(game.mapConfig?.gameType);
        const movementMode = resolveFlexibleMovement(
          game.mapConfig?.flexibleMovement,
          rulesMode,
        );
        launchCampaign(
          game.name,
          built.slots,
          size,
          'asyncMultiplayer',
          'invite',
          galaxyShape,
          visibilityMode,
          multiplierMode,
          movementMode,
          rulesMode,
        );
      },
    );
  };

  const handleForfeitAsyncGame = (game: ApiGame) => {
    setCardMenu(null);
    if (forfeitingGameId !== null) {
      return;
    }
    showConfirm(
      'Forfeit this game?',
      'The AI will take over your empire. You leave this game until you tap Rejoin. You will not get turn alerts while sitting out.',
      () => {
        setForfeitingGameId(game.id);
        void (async () => {
          try {
            if (!game.isMyTurn) {
              await forfeitGame(game.id);
              await refreshAsyncGames();
              return;
            }
            const detail = await getGame(game.id);
            if (
              isLocalPlayerForfeited(detail, currentUser?.id, currentUser?.username) ||
              detail.status !== 'in_progress'
            ) {
              await refreshAsyncGames();
              return;
            }
            if (!detail.isMyTurn) {
              await forfeitGame(detail.id);
              await refreshAsyncGames();
              return;
            }
            loadAsyncGame(detail);
            await forfeitCurrentPlayer();
            clearReturnHome();
            await refreshAsyncGames();
          } catch (err) {
            showAlert(
              'Could not forfeit',
              err instanceof ApiError ? err.message : 'Try again.',
            );
          } finally {
            setForfeitingGameId(null);
          }
        })();
      },
    );
  };

  const handleOpenAsyncGame = (gameId: number) => {
    if (loadingGameId !== null) {
      return;
    }
    if (invites.some((invite) => invite.game.id === gameId)) {
      return;
    }
    const summary = asyncGames.find((g) => g.id === gameId);
    const canViewFinalBattle =
      summary !== undefined &&
      summary.status === 'finished' &&
      finalBattleViewedByGameId[String(summary.id)] !== true;
    if (
      summary !== undefined &&
      (summary.status === 'waiting_for_players' ||
        (isAsyncMultiplayerApiGame(summary) &&
          !summary.isMyTurn &&
          !canViewFinalBattle))
    ) {
      return;
    }
    if (
      summary !== undefined &&
      isLocalPlayerForfeited(summary, currentUser?.id, currentUser?.username)
    ) {
      return;
    }
    setLoadingGameId(gameId);
    void (async () => {
      try {
        const detail = await getGame(gameId);
        const detailCanViewFinalBattle =
          detail.status === 'finished' &&
          finalBattleViewedByGameId[String(detail.id)] !== true;
        if (
          detail.status === 'waiting_for_players' ||
          (isAsyncMultiplayerApiGame(detail) &&
            !detail.isMyTurn &&
            !detailCanViewFinalBattle)
        ) {
          setLoadingGameId(null);
          return;
        }
        if (
          isLocalPlayerForfeited(detail, currentUser?.id, currentUser?.username)
        ) {
          setLoadingGameId(null);
          return;
        }
        loadAsyncGame(detail);
        setLoadingGameId(null);
        navigation.navigate('Game');
      } catch {
        setLoadingGameId(null);
        showAlert('Load Failed', 'Could not load game. Check your connection.');
      }
    })();
  };

  const handleRejoinAsyncGame = (game: ApiGame) => {
    setCardMenu(null);
    if (rejoiningGameId !== null) {
      return;
    }
    setRejoiningGameId(game.id);
    void (async () => {
      try {
        await rejoinGame(game.id);
        await refreshAsyncGames();
      } catch (err) {
        showAlert(
          'Could not rejoin',
          err instanceof ApiError ? err.message : 'Try again.',
        );
      } finally {
        setRejoiningGameId(null);
      }
    })();
  };

  const handleAcceptInvite = (invite: ApiInvite) => {
    setInviteLoadingId(invite.id);
    void (async () => {
      try {
        const result = await acceptInvite(invite.id);
        setInvites((prev) => prev.filter((item) => item.id !== invite.id));
        if (result.gameStarted) {
          await refreshAsyncGames();
        }
      } catch {
        showAlert('Error', 'Could not accept invite.');
      } finally {
        setInviteLoadingId(null);
      }
    })();
  };

  const handleEditAsyncGame = (game: ApiGame) => {
    setCardMenu(null);
    setEditingGameId(game.id);
    setEditingGameName(game.name);
  };

  const handleSaveGameName = async (newName: string) => {
    if (!editingGameId) return;

    try {
      setIsEditingGame(true);
      await updateGameName(editingGameId, newName);
      setAsyncGames((prev) =>
        prev.map((game) =>
          game.id === editingGameId ? { ...game, name: newName } : game,
        ),
      );
      setEditingGameId(null);
      setEditingGameName('');
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : 'Could not update game name. Check your connection.';
      throw new Error(message);
    } finally {
      setIsEditingGame(false);
    }
  };

  const handleDeleteAsyncGame = (game: ApiGame) => {
    setCardMenu(null);
    showConfirm(
      'Delete Game',
      `Permanently delete "${game.name}"? This cannot be undone.`,
      () => {
            setDeletingGameId(game.id);
            void (async () => {
              try {
                await deleteApiGame(game.id);
                setAsyncGames((prev) => prev.filter((item) => item.id !== game.id));
                setSessionCreatedGameIds((prev) => {
                  const next = new Set(prev);
                  next.delete(game.id);
                  return next;
                });
                const localRecord = games.find((record) => record.asyncGameId === game.id);
                if (localRecord) {
                  deleteLocalGame(localRecord.id);
                }
              } catch (err) {
                const message =
                  err instanceof ApiError
                    ? err.message
                    : 'Could not delete game. Check your connection.';
                showAlert('Delete Failed', message);
              } finally {
                setDeletingGameId(null);
              }
            })();
      },
    );
  };

  const handleDeclineInvite = (invite: ApiInvite) => {
    setInviteLoadingId(invite.id);
    void (async () => {
      try {
        await declineInvite(invite.id);
        setInvites((prev) => prev.filter((item) => item.id !== invite.id));
      } catch {
        showAlert('Error', 'Could not decline invite.');
      } finally {
        setInviteLoadingId(null);
      }
    })();
  };

  if (isCreating) {
    return (
      <SafeAreaView style={styles.safeArea}>
        {renderHomeMenuDropdown()}
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.createNavRow}>
            <Pressable
              style={({ pressed }) => [styles.backButton, pressed && styles.backButtonPressed]}
              onPress={() => setIsCreating(false)}
            >
              <Text style={styles.backButtonText}>← Back</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [
                styles.createNavMenuButton,
                pressed && styles.homeMenuButtonPressed,
              ]}
              onPress={() => setHomeMenuVisible(true)}
              hitSlop={8}
            >
              <Text style={styles.homeMenuButtonText}>⋮</Text>
              {pendingRequestCount > 0 && (
                <View style={styles.homeMenuButtonBadge}>
                  <Text style={styles.homeMenuButtonBadgeText}>
                    {pendingRequestCount > 9 ? '9+' : pendingRequestCount}
                  </Text>
                </View>
              )}
            </Pressable>
          </View>

          <View style={styles.header}>
            <Text style={styles.eyebrow}>CREATE GAME</Text>
            <Text style={styles.title}>Create{'\n'}Game</Text>
            <View style={styles.titleRule} />
          </View>

          <View style={styles.section}>
            <Text style={styles.label}>Game type</Text>
            <View style={styles.gameTypeRow}>
              {([
                { id: 'classic' as const, title: 'Classic' },
                {
                  id: 'totalAnnihilation' as const,
                  title: 'Total Annihilation',
                  badge: 'In Development',
                },
              ]).map((option) => {
                const selected = gameType === option.id;
                const accessibilityLabel =
                  'badge' in option && option.badge !== undefined
                    ? `${option.title}, ${option.badge}`
                    : option.title;
                return (
                  <Pressable
                    key={option.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={accessibilityLabel}
                    style={({ pressed }) => [
                      styles.gameTypeTab,
                      selected && styles.gameTypeTabSelected,
                      pressed && !selected && styles.gameTypeTabPressed,
                    ]}
                    onPress={() => {
                      setGameType(option.id);
                      if (isTotalAnnihilation(option.id)) {
                        setFlexibleMovement('on');
                        setSettingHelp((current) =>
                          current === 'visibility' || current === 'movement'
                            ? null
                            : current,
                        );
                      }
                    }}
                  >
                    <Text
                      style={[
                        styles.gameTypeTabTitle,
                        selected && styles.gameTypeTabTitleSelected,
                      ]}
                    >
                      {option.title}
                    </Text>
                    {'badge' in option && option.badge !== undefined && (
                      <Text
                        style={[
                          styles.gameTypeTabBadge,
                          selected && styles.gameTypeTabBadgeSelected,
                        ]}
                      >
                        {option.badge}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.label}>Campaign name</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Daniel v Nery v 2AIs"
              placeholderTextColor={COLORS.textMuted}
              value={gameName}
              onChangeText={(text) => {
                setGameNameDirty(true);
                setGameName(text);
              }}
              autoCapitalize="words"
              autoCorrect={false}
              maxLength={100}
            />
          </View>

          <View style={styles.section}>
            <Text style={styles.label}>Players ({playerSlots.length})</Text>
            <View style={styles.slotList}>
              {playerSlots.map((slot, index) => (
                <View key={index} style={styles.slotRow}>
                  <View style={styles.slotHeader}>
                    <Text style={styles.slotNumber}>Slot {index + 1}</Text>
                    {index === 0 ? (
                      <Text style={styles.slotLabel}>You · Human</Text>
                    ) : (
                      <View style={styles.slotTypeToggle}>
                        <Pressable
                          style={({ pressed }) => [
                            styles.slotTypeChip,
                            slot.type === 'human' && styles.slotTypeChipSelected,
                            pressed && slot.type !== 'human' && styles.slotTypeChipPressed,
                          ]}
                          onPress={() => setSlotType(index, 'human')}
                        >
                          <Text
                            style={[
                              styles.slotTypeChipText,
                              slot.type === 'human' && styles.slotTypeChipTextSelected,
                            ]}
                          >
                            Human
                          </Text>
                        </Pressable>
                        <Pressable
                          style={({ pressed }) => [
                            styles.slotTypeChip,
                            slot.type === 'ai' && styles.slotTypeChipSelected,
                            pressed && slot.type !== 'ai' && styles.slotTypeChipPressed,
                          ]}
                          onPress={() => setSlotType(index, 'ai')}
                        >
                          <Text
                            style={[
                              styles.slotTypeChipText,
                              slot.type === 'ai' && styles.slotTypeChipTextSelected,
                            ]}
                          >
                            AI
                          </Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                  {slot.type === 'human' &&
                    (index === 0 || playMode === 'passAndPlay' ? (
                      <TextInput
                        style={styles.slotNameInput}
                        placeholder="Player name"
                        placeholderTextColor={COLORS.textMuted}
                        value={slot.name ?? ''}
                        onChangeText={(text) => setSlotName(index, text)}
                        autoCapitalize="words"
                        autoCorrect={false}
                        multiline={false}
                      />
                    ) : fillMode === 'open' ? (
                      <Text style={styles.openSeatLabel}>Open seat</Text>
                    ) : (
                      <View style={styles.friendPickerRow}>
                        <Pressable
                          style={({ pressed }) => [
                            styles.friendPickerSelect,
                            pressed && styles.friendPickerSelectPressed,
                          ]}
                          onPress={() => openFriendPicker(index)}
                        >
                          <Text
                            style={
                              slot.name?.trim()
                                ? styles.friendPickerSelectedText
                                : styles.friendPickerPlaceholderText
                            }
                          >
                            {slot.name?.trim() || 'Select a friend'}
                          </Text>
                        </Pressable>
                        {slot.userId != null && (
                          <Pressable
                            style={({ pressed }) => [
                              styles.friendPickerClearButton,
                              pressed && styles.friendPickerClearButtonPressed,
                            ]}
                            onPress={() => clearSlotFriend(index)}
                            hitSlop={8}
                          >
                            <Text style={styles.friendPickerClearText}>✕</Text>
                          </Pressable>
                        )}
                      </View>
                    ))}
                </View>
              ))}
            </View>
            <View style={styles.slotActionsRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.addPlayerButton,
                  pressed && styles.addPlayerButtonPressed,
                  playerSlots.length >= 8 && styles.addPlayerButtonDisabled,
                ]}
                onPress={addPlayerSlot}
                disabled={playerSlots.length >= 8}
              >
                <Text
                  style={[
                    styles.addPlayerButtonText,
                    playerSlots.length >= 8 && styles.addPlayerButtonTextDisabled,
                  ]}
                >
                  Add Player
                </Text>
              </Pressable>
              {playerSlots.length > 2 && (
                <Pressable
                  style={({ pressed }) => [
                    styles.removePlayerButton,
                    pressed && styles.removePlayerButtonPressed,
                  ]}
                  onPress={removeLastSlot}
                >
                  <Text style={styles.removePlayerButtonText}>Remove</Text>
                </Pressable>
              )}
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.label}>Play mode</Text>
            <View style={styles.playModeRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.playModeCard,
                  playMode === 'passAndPlay' && styles.playModeCardSelected,
                  pressed && playMode !== 'passAndPlay' && styles.playModeCardPressed,
                ]}
                onPress={() => setPlayMode('passAndPlay')}
              >
                <Text
                  style={[
                    styles.playModeTitle,
                    playMode === 'passAndPlay' && styles.playModeTitleSelected,
                  ]}
                >
                  Pass & Play
                </Text>
                <Text
                  style={[
                    styles.playModeSubtitle,
                    playMode === 'passAndPlay' && styles.playModeSubtitleSelected,
                  ]}
                >
                  Share one device
                </Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  styles.playModeCard,
                  playMode === 'asyncMultiplayer' && styles.playModeCardSelected,
                  pressed && playMode !== 'asyncMultiplayer' && styles.playModeCardPressed,
                ]}
                onPress={() => setPlayMode('asyncMultiplayer')}
              >
                <Text
                  style={[
                    styles.playModeTitle,
                    playMode === 'asyncMultiplayer' && styles.playModeTitleSelected,
                  ]}
                >
                  Play with Friends
                </Text>
                <Text
                  style={[
                    styles.playModeSubtitle,
                    playMode === 'asyncMultiplayer' && styles.playModeSubtitleSelected,
                  ]}
                >
                  Separate devices
                </Text>
              </Pressable>
            </View>
          </View>

          {playMode === 'asyncMultiplayer' && (
            <View style={styles.section}>
              <Text style={styles.label}>Fill seats</Text>
              <View style={styles.slotTypeToggle}>
                <Pressable
                  style={({ pressed }) => [
                    styles.slotTypeChip,
                    fillMode === 'invite' && styles.slotTypeChipSelected,
                    pressed && fillMode !== 'invite' && styles.slotTypeChipPressed,
                  ]}
                  onPress={() => selectFillMode('invite')}
                >
                  <Text
                    style={[
                      styles.slotTypeChipText,
                      fillMode === 'invite' && styles.slotTypeChipTextSelected,
                    ]}
                  >
                    Invite friends
                  </Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.slotTypeChip,
                    fillMode === 'open' && styles.slotTypeChipSelected,
                    pressed && fillMode !== 'open' && styles.slotTypeChipPressed,
                  ]}
                  onPress={() => selectFillMode('open')}
                >
                  <Text
                    style={[
                      styles.slotTypeChipText,
                      fillMode === 'open' && styles.slotTypeChipTextSelected,
                    ]}
                  >
                    Open lobby
                  </Text>
                </Pressable>
              </View>
              <Text style={styles.fillModeHint}>
                {fillMode === 'invite'
                  ? 'Pick friends for each human seat. The game starts for you immediately.'
                  : 'Human seats after you stay open. Anyone can join from Find Game.'}
              </Text>
            </View>
          )}

          <View style={styles.section}>
            <Text style={styles.label}>Map size</Text>
            <View style={styles.mapSizeRow}>
              {(Object.keys(MAP_SIZE_CONFIG) as MapSize[]).map((size) => {
                const selected = mapSize === size;
                return (
                  <Pressable
                    key={size}
                    style={({ pressed }) => [
                      styles.mapSizeButton,
                      selected && styles.mapSizeButtonSelected,
                      pressed && !selected && styles.mapSizeButtonPressed,
                    ]}
                    onPress={() => setMapSize(size)}
                  >
                    <Text style={[styles.mapSizeLabel, selected && styles.mapSizeLabelSelected]}>
                      {MAP_SIZE_LABELS[size]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.label}>Map type</Text>
            <View style={styles.mapTypeRow}>
              <View style={styles.mapTypeSelectWrap}>
                <select
                  value={galaxyShapeChoice}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    if (next === 'random' || isGalaxyShape(next)) {
                      setGalaxyShapeChoice(next);
                    }
                  }}
                  style={MAP_TYPE_SELECT_STYLE}
                >
                  {MAP_TYPE_OPTIONS.map((shape) => (
                    <option key={shape} value={shape}>
                      {shape === 'random' ? 'Random' : GALAXY_SHAPE_LABELS[shape]}
                    </option>
                  ))}
                </select>
                <Text style={styles.mapTypeSelectChevron} pointerEvents="none">
                  ▾
                </Text>
              </View>
              <View style={styles.mapTypePreview}>
                <GalaxyShapePreview shape={galaxyShapeChoice} />
              </View>
            </View>
            {galaxyShapeChoice !== 'random' && (
              <Text style={styles.mapTypeEstimate}>
                The shape shown is an estimate.
              </Text>
            )}
          </View>

          {gameType === 'classic' && (
          <View style={styles.section}>
            <View style={styles.settingLabelRow}>
              <Text style={styles.settingLabel}>Visibility</Text>
              <Pressable
                onPress={() =>
                  setSettingHelp((current) => (current === 'visibility' ? null : 'visibility'))
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Explain visibility"
                style={[
                  styles.settingHelpButton,
                  settingHelp === 'visibility' && styles.settingHelpButtonOpen,
                ]}
              >
                <Text
                  style={[
                    styles.settingHelpMark,
                    settingHelp === 'visibility' && styles.settingHelpMarkOpen,
                  ]}
                >
                  ?
                </Text>
              </Pressable>
            </View>
            {settingHelp === 'visibility' && (
              <View style={styles.settingHelpTooltip}>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>Classic. </Text>
                  Planet class is visible on every world. Enemy fleets stay hidden.
                </Text>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>Fog. </Text>
                  Class, owner, and troop counts show within one turn of your planets, up to 15 clicks, and within one turn of your ships in space, up to 7 clicks. Enemy fleets appear, with owner and size, when they fly that close. Ships sent earlier in the same round stay hidden until the round ends.
                </Text>
              </View>
            )}
            <View style={styles.visibilityRow}>
              {(['classic', 'fog'] as const).map((mode) => {
                const selected = visibility === mode;
                return (
                  <Pressable
                    key={mode}
                    style={({ pressed }) => [
                      styles.slotTypeChip,
                      selected && styles.slotTypeChipSelected,
                      pressed && !selected && styles.slotTypeChipPressed,
                    ]}
                    onPress={() => setVisibility(mode)}
                  >
                    <Text
                      style={[
                        styles.slotTypeChipText,
                        selected && styles.slotTypeChipTextSelected,
                      ]}
                    >
                      {mode === 'classic' ? 'Classic' : 'Fog'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          )}

          <View style={styles.section}>
            <View style={styles.settingLabelRow}>
              <Text style={styles.settingLabel}>Multipliers</Text>
              <Pressable
                onPress={() =>
                  setSettingHelp((current) => (current === 'multipliers' ? null : 'multipliers'))
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Explain multipliers"
                style={[
                  styles.settingHelpButton,
                  settingHelp === 'multipliers' && styles.settingHelpButtonOpen,
                ]}
              >
                <Text
                  style={[
                    styles.settingHelpMark,
                    settingHelp === 'multipliers' && styles.settingHelpMarkOpen,
                  ]}
                >
                  ?
                </Text>
              </Pressable>
            </View>
            {settingHelp === 'multipliers' && (
              <View style={styles.settingHelpTooltip}>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>Off. </Text>
                  Every world has the normal build cost and output.
                </Text>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>On. </Text>
                  About one planet in ten is a hidden ×1.25, ×1.5, ×1.75, or ×2, spread across the map. Home planets are never marked. Building there costs that much more, and its gold, troops, and research are multiplied the same way. The mark shows only after you own it.
                </Text>
              </View>
            )}
            <View style={styles.visibilityRow}>
              {(['off', 'on'] as const).map((mode) => {
                const selected = planetMultipliers === mode;
                return (
                  <Pressable
                    key={mode}
                    style={({ pressed }) => [
                      styles.slotTypeChip,
                      selected && styles.slotTypeChipSelected,
                      pressed && !selected && styles.slotTypeChipPressed,
                    ]}
                    onPress={() => setPlanetMultipliers(mode)}
                  >
                    <Text
                      style={[
                        styles.slotTypeChipText,
                        selected && styles.slotTypeChipTextSelected,
                      ]}
                    >
                      {mode === 'off' ? 'Off' : 'On'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {gameType === 'classic' && (
          <View style={styles.section}>
            <View style={styles.settingLabelRow}>
              <Text style={styles.settingLabel}>Flexible Movement</Text>
              <Pressable
                onPress={() =>
                  setSettingHelp((current) => (current === 'movement' ? null : 'movement'))
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Explain flexible movement"
                style={[
                  styles.settingHelpButton,
                  settingHelp === 'movement' && styles.settingHelpButtonOpen,
                ]}
              >
                <Text
                  style={[
                    styles.settingHelpMark,
                    settingHelp === 'movement' && styles.settingHelpMarkOpen,
                  ]}
                >
                  ?
                </Text>
              </Pressable>
            </View>
            {settingHelp === 'movement' && (
              <View style={styles.settingHelpTooltip}>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>Off. </Text>
                  Troops fly straight from one planet to another.
                </Text>
                <Text style={styles.settingHelpLine}>
                  <Text style={styles.settingHelpOption}>On. </Text>
                  Research range is a fuel tank. Drag a path that can bend or stop in space. A longer path than the tank allows cannot be plotted. Landing on a planet refills the tank. Troops stopped in space keep the fuel they have left, and later research stretches that share.
                </Text>
              </View>
            )}
            <View style={styles.visibilityRow}>
              {(['off', 'on'] as const).map((mode) => {
                const selected = flexibleMovement === mode;
                return (
                  <Pressable
                    key={mode}
                    style={({ pressed }) => [
                      styles.slotTypeChip,
                      selected && styles.slotTypeChipSelected,
                      pressed && !selected && styles.slotTypeChipPressed,
                    ]}
                    onPress={() => setFlexibleMovement(mode)}
                  >
                    <Text
                      style={[
                        styles.slotTypeChipText,
                        selected && styles.slotTypeChipTextSelected,
                      ]}
                    >
                      {mode === 'off' ? 'Off' : 'On'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          )}

          {playerSlots.some((slot) => slot.type === 'ai') && (
            <View style={styles.section}>
              <View style={styles.observerToggleRow}>
                <View style={styles.observerToggleLabels}>
                  <Text style={styles.observerToggleTitle}>Watch AI Turns</Text>
                  <Text style={styles.observerToggleSubtitle}>
                    Development only: pauses after each AI turn so you can inspect behavior while training and tuning the AI. This is not a normal game mode.
                  </Text>
                </View>
                <Switch
                  value={aiObserverMode}
                  onValueChange={setAiObserverMode}
                  trackColor={{ false: COLORS.border, true: COLORS.accentDim }}
                  thumbColor={aiObserverMode ? COLORS.accent : COLORS.panel}
                />
              </View>
            </View>
          )}

          {isLocalDevEnvironment() && (
            <View style={styles.section}>
              <Text style={styles.settingLabel}>Local sandbox</Text>
              <Text style={styles.observerToggleSubtitle}>
                Total Annihilation pass-and-play with two humans. Each owns half the map.
                Every planet is class A–E, filled with factories set to full gold, 5
                fighters each, and both players start with 10,000 gold. Fog and flexible
                movement are on. Only available when running locally.
              </Text>
              <Pressable
                style={({ pressed }) => [
                  styles.launchButton,
                  styles.debugSplitMapButton,
                  pressed && styles.launchButtonPressed,
                ]}
                onPress={() => {
                  const p1 =
                    (playerSlots[0]?.name ?? '').trim() ||
                    currentUser?.username ||
                    DEFAULT_PLAYER_NAME;
                  const p2 = (playerSlots[1]?.name ?? '').trim() || 'Player 2';
                  startDebugSplitMapGame(p1, p2);
                  navigation.navigate('Game');
                }}
              >
                <Text style={styles.launchButtonText}>Launch Split Map Sandbox</Text>
              </Pressable>
            </View>
          )}

          <Pressable
            style={({ pressed }) => [styles.launchButton, (pressed || isLaunching) && styles.launchButtonPressed]}
            onPress={isLaunching ? undefined : handleLaunch}
            disabled={isLaunching}
          >
            {isLaunching ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <Text style={styles.launchButtonText}>
                {playMode === 'asyncMultiplayer' &&
                fillMode === 'open' &&
                playerSlots.slice(1).some((slot) => slot.type === 'human')
                  ? 'Create Game'
                  : 'Launch Campaign'}
              </Text>
            )}
          </Pressable>
        </ScrollView>

        <Modal
          visible={friendPickerSlotIndex !== null}
          transparent
          animationType="fade"
          onRequestClose={() => setFriendPickerSlotIndex(null)}
        >
          <Pressable
            style={styles.modalBackdrop}
            onPress={() => setFriendPickerSlotIndex(null)}
          >
            <Pressable style={styles.friendPickerModalCard} onPress={() => {}}>
              <View style={styles.friendPickerModalHeader}>
                <View style={styles.friendPickerModalTitleRow}>
                  <Text style={styles.friendPickerModalTitle}>Pick a Friend</Text>
                  {friendsLoading ? (
                    <ActivityIndicator size="small" color={COLORS.accent} />
                  ) : null}
                </View>
                <Pressable
                  onPress={() => setFriendPickerSlotIndex(null)}
                  hitSlop={12}
                >
                  <Text style={styles.friendPickerModalClose}>✕</Text>
                </Pressable>
              </View>

              {friendsLoading && friends.length === 0 ? (
                <View style={styles.friendPickerEmptyState}>
                  <ActivityIndicator color={COLORS.accent} />
                </View>
              ) : friends.length === 0 ? (
                <View style={styles.friendPickerEmptyState}>
                  <Text style={styles.friendPickerEmptyText}>
                    No friends yet — add friends first
                  </Text>
                  <Pressable
                    style={({ pressed }) => [
                      styles.friendPickerGoButton,
                      pressed && styles.friendPickerGoButtonPressed,
                    ]}
                    onPress={() => {
                      setFriendPickerSlotIndex(null);
                      navigation.navigate('Friends');
                    }}
                  >
                    <Text style={styles.friendPickerGoButtonText}>Go to Friends</Text>
                  </Pressable>
                </View>
              ) : (
                <ScrollView
                  style={styles.friendPickerList}
                  showsVerticalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                >
                  {friends.map((friend) => (
                    <Pressable
                      key={friend.friendshipId}
                      style={({ pressed }) => [
                        styles.friendPickerListRow,
                        pressed && styles.friendPickerListRowPressed,
                      ]}
                      onPress={() => {
                        if (friendPickerSlotIndex !== null) {
                          selectFriendForSlot(friendPickerSlotIndex, friend);
                        }
                      }}
                    >
                      <Text style={styles.friendPickerListRowText}>
                        {friend.user.username}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              )}
            </Pressable>
          </Pressable>
        </Modal>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      {renderHomeMenuDropdown()}
      {renderGameCardMenu()}
      <View style={styles.lobbyContainer}>
        <ScrollView
          contentContainerStyle={styles.lobbyScrollContent}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.headerWithMenu}>
            <View style={styles.header}>
              <Text style={styles.eyebrow}>{APP_NAME_UPPER}</Text>
              <Text style={styles.title}>Command{'\n'}Center</Text>
              <View style={styles.titleRule} />
              <Pressable
                style={({ pressed }) => [
                  styles.refreshButtonBelowHeader,
                  pressed && styles.refreshButtonBelowHeaderPressed,
                  isRefreshing && styles.refreshButtonBelowHeaderDisabled,
                ]}
                onPress={handleManualRefresh}
                disabled={isRefreshing}
              >
                {isRefreshing ? (
                  <ActivityIndicator color={COLORS.accent} size="small" />
                ) : (
                  <Text style={styles.refreshButtonBelowHeaderText}>Refresh</Text>
                )}
              </Pressable>
            </View>
            <Pressable
              style={({ pressed }) => [styles.homeMenuButton, pressed && styles.homeMenuButtonPressed]}
              onPress={() => setHomeMenuVisible(true)}
              hitSlop={8}
            >
              <Text style={styles.homeMenuButtonText}>⋮</Text>
              {pendingRequestCount > 0 && (
                <View style={styles.homeMenuButtonBadge}>
                  <Text style={styles.homeMenuButtonBadgeText}>
                    {pendingRequestCount > 9 ? '9+' : pendingRequestCount}
                  </Text>
                </View>
              )}
            </Pressable>
          </View>

          {invites.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.label}>Game Invites ({invites.length})</Text>
              <View style={styles.inviteList}>
                {invites.map((invite) => {
                  const isLoading = inviteLoadingId === invite.id;

                  return (
                    <View key={invite.id} style={styles.inviteCard}>
                      <Text style={styles.inviteGameName}>{invite.game.name}</Text>
                      <Text style={styles.inviteFromText}>
                        From: {invite.inviter.username}
                      </Text>
                      {isLoading ? (
                        <ActivityIndicator
                          style={styles.inviteLoadingIndicator}
                          color={COLORS.accent}
                        />
                      ) : (
                        <View style={styles.inviteActionsRow}>
                          <Pressable
                            style={({ pressed }) => [
                              styles.inviteAcceptButton,
                              pressed && styles.inviteAcceptButtonPressed,
                            ]}
                            onPress={() => handleAcceptInvite(invite)}
                          >
                            <Text style={styles.inviteAcceptButtonText}>Accept</Text>
                          </Pressable>
                          <Pressable
                            style={({ pressed }) => [
                              styles.inviteDeclineButton,
                              pressed && styles.inviteDeclineButtonPressed,
                            ]}
                            onPress={() => handleDeclineInvite(invite)}
                          >
                            <Text style={styles.inviteDeclineButtonText}>Decline</Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
            </View>
          )}

          {(asyncGamesLoading || sortedAsyncGames.length > 0) && (
            <View style={styles.section}>
              <Text style={styles.label}>Games In Progress</Text>
              {asyncGamesLoading ? (
                <ActivityIndicator
                  style={styles.asyncGamesSectionLoader}
                  color={COLORS.accent}
                />
              ) : (
                <View style={styles.gameList}>
                  {sortedAsyncGames.map((game) => (
                    <AsyncGameCard
                      key={game.id}
                      game={game}
                      isLoading={loadingGameId === game.id}
                      anyCardLoading={
                        loadingGameId !== null ||
                        deletingGameId !== null ||
                        editingGameId !== null ||
                        rejoiningGameId !== null ||
                        forfeitingGameId !== null ||
                        isLaunching
                      }
                      currentUserId={currentUser?.id}
                      currentUsername={currentUser?.username}
                      finalBattleViewedByGameId={finalBattleViewedByGameId}
                      onPress={() => handleOpenAsyncGame(game.id)}
                      onOpenMenu={() => setCardMenu({ kind: 'async', id: game.id })}
                    />
                  ))}
                </View>
              )}
            </View>
          )}

          {_hasHydrated && soloGames.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.label}>Solos</Text>
              <View style={styles.gameList}>
                {soloGames.map((record) => (
                  <GameCard
                    key={record.id}
                    record={record}
                    onPress={() => handleResume(record.id)}
                    onOpenMenu={() => setCardMenu({ kind: 'local', id: record.id })}
                  />
                ))}
              </View>
            </View>
          )}

          {_hasHydrated && passAndPlayGames.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.label}>Pass & Play</Text>
              <View style={styles.gameList}>
                {passAndPlayGames.map((record) => (
                  <GameCard
                    key={record.id}
                    record={record}
                    onPress={() => handleResume(record.id)}
                    onOpenMenu={() => setCardMenu({ kind: 'local', id: record.id })}
                  />
                ))}
              </View>
            </View>
          )}

          {_hasHydrated &&
          localGames.length === 0 &&
          sortedAsyncGames.length === 0 &&
          !asyncGamesLoading ? (
            <Text style={styles.emptyMessage}>No active campaigns.{'\n'}Start a new one below.</Text>
          ) : null}
        </ScrollView>

        <View style={styles.lobbyFooter}>
          <View style={styles.lobbyFooterRow}>
            <Pressable
              style={({ pressed }) => [
                styles.findGameButton,
                pressed && styles.launchButtonPressed,
              ]}
              onPress={() => navigation.navigate('FindGame')}
            >
              <Text style={styles.launchButtonText}>Find Game</Text>
              {findGameBadgeCount > 0 && (
                <View style={styles.findGameBadge}>
                  <Text style={styles.findGameBadgeText}>
                    {findGameBadgeCount > 9 ? '9+' : findGameBadgeCount}
                  </Text>
                </View>
              )}
            </Pressable>
            <Pressable
              style={({ pressed }) => [
                styles.newCampaignButton,
                pressed && styles.launchButtonPressed,
              ]}
              onPress={() => {
                setGameNameDirty(false);
                setIsCreating(true);
              }}
            >
              <Text style={styles.launchButtonText}>Create Game</Text>
            </Pressable>
          </View>
        </View>
      </View>
      <EditGameNameModal
        visible={editingGameId !== null}
        gameName={editingGameName}
        onClose={() => {
          setEditingGameId(null);
          setEditingGameName('');
        }}
        onSave={handleSaveGameName}
        isLoading={isEditingGame}
      />
      <ConversationModal
        visible={selectedChatGameId !== null}
        onClose={() => setSelectedChatGameId(null)}
        onMessagesRead={markGameMessagesRead}
        gameId={selectedChatGameId ?? 0}
        gameName={selectedChatGame?.name ?? ''}
        myUserId={currentUser?.id ?? 0}
      />
      {(forfeitingGameId !== null || isLaunching) && (
        <View style={styles.lobbyBusyOverlay} pointerEvents="auto">
          <ActivityIndicator size="large" color={COLORS.accent} />
          <Text style={styles.lobbyBusyOverlayText}>
            {isLaunching
              ? 'Creating game…'
              : isResolvingAiTurns
                ? 'The AI is taking over…'
                : isSubmittingTurn
                  ? 'Submitting turn…'
                  : 'Sitting out…'}
          </Text>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: BG_COLOR,
  },
  lobbyContainer: {
    flex: 1,
    overflow: 'visible',
  },
  lobbyScrollContent: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingBottom: 16,
  },
  lobbyFooter: {
    paddingHorizontal: 24,
    paddingBottom: 24,
    paddingTop: 8,
    overflow: 'visible',
  },
  lobbyFooterRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 10,
    overflow: 'visible',
  },
  findGameButton: {
    flex: 1,
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    overflow: 'visible',
  },
  findGameBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    backgroundColor: '#c0392b',
    borderRadius: 10,
    minWidth: 22,
    paddingHorizontal: 6,
    paddingVertical: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  findGameBadgeText: {
    color: '#fff',
    fontSize: 11,
    fontWeight: '700',
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingBottom: 32,
  },
  headerWithMenu: {
    position: 'relative',
    marginTop: 16,
    marginBottom: 32,
  },
  header: {
    flex: 1,
  },
  eyebrow: {
    color: COLORS.accent,
    fontSize: 11,
    letterSpacing: 4,
    marginBottom: 12,
  },
  title: {
    color: COLORS.text,
    fontSize: 40,
    fontWeight: '200',
    letterSpacing: 6,
    lineHeight: 48,
  },
  titleRule: {
    width: 48,
    height: 2,
    backgroundColor: COLORS.accent,
    marginTop: 16,
    marginBottom: 12,
  },
  emptyMessage: {
    color: COLORS.textMuted,
    fontSize: 14,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 48,
    letterSpacing: 0.5,
  },
  inviteList: {
    gap: 10,
  },
  inviteCard: {
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 10,
    padding: 16,
    gap: 10,
  },
  inviteGameName: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  inviteFromText: {
    color: COLORS.textMuted,
    fontSize: 13,
    letterSpacing: 0.3,
  },
  inviteActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  inviteAcceptButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: COLORS.accent,
    alignItems: 'center',
  },
  inviteAcceptButtonPressed: {
    opacity: 0.85,
  },
  inviteAcceptButtonText: {
    color: COLORS.background,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  inviteDeclineButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  inviteDeclineButtonPressed: {
    borderColor: COLORS.textMuted,
    opacity: 0.85,
  },
  inviteDeclineButtonText: {
    color: COLORS.textMuted,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  inviteLoadingIndicator: {
    marginTop: 4,
    alignSelf: 'flex-start',
  },
  gameList: {
    gap: 12,
  },
  gameCard: {
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 10,
    padding: 16,
  },
  gameCardVictory: {
    backgroundColor: '#eaf5ec',
    borderColor: '#2e8a50',
  },
  gameCardDefeat: {
    backgroundColor: '#fdecea',
    borderColor: '#c0392b',
  },
  gameCardPressed: {
    borderColor: COLORS.accent,
  },
  gameCardDisabled: {
    opacity: 0.75,
  },
  gameCardMuted: {
    opacity: 0.9,
  },
  gameCardLoading: {
    opacity: 0.7,
  },
  asyncGameCardBody: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 12,
  },
  asyncGameCardMain: {
    flex: 1,
    minWidth: 0,
  },
  asyncGameCardActions: {
    flexDirection: 'column',
    alignItems: 'flex-end',
    alignSelf: 'stretch',
    flexShrink: 0,
  },
  asyncGameCardActionsTop: {
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: 8,
  },
  gameCardMenuButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: 'white',
    minWidth: 36,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  gameCardMenuButtonPressed: {
    opacity: 0.85,
    borderColor: COLORS.accent,
  },
  gameCardMenuButtonText: {
    color: COLORS.textMuted,
    fontSize: 20,
    lineHeight: 24,
  },
  gameCardMenuDangerText: {
    color: '#c0392b',
  },
  cardMenuModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
  },
  lobbyBusyOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(245, 240, 235, 0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    zIndex: 50,
  },
  lobbyBusyOverlayText: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  asyncGameCardActionsBottom: {
    marginTop: 'auto',
    paddingTop: 8,
  },
  asyncGameEditButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: 'white',
    minWidth: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  asyncGameEditButtonPressed: {
    opacity: 0.85,
    borderColor: COLORS.accent,
  },
  asyncGameEditButtonText: {
    color: COLORS.accent,
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  asyncGameDeleteButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#e8b4b0',
    backgroundColor: '#fdf5f4',
    minWidth: 56,
    alignItems: 'center',
    justifyContent: 'center',
  },
  asyncGameDeleteButtonPressed: {
    opacity: 0.85,
    borderColor: '#c0392b',
  },
  asyncGameDeleteButtonText: {
    color: '#c0392b',
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  asyncGameChatButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: 'white',
    minWidth: 36,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  asyncGameChatButtonPressed: {
    opacity: 0.85,
    borderColor: COLORS.accent,
  },
  asyncGameChatButtonText: {
    fontSize: 14,
  },
  chatUnreadBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#e53935',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chatUnreadBadgeText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '600',
  },
  asyncAlertBadgeVictory: {
    backgroundColor: '#2e8a50',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  asyncAlertBadgeDefeat: {
    backgroundColor: '#c0392b',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  asyncAlertBadgeFinished: {
    backgroundColor: COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  asyncAlertBadgeFinishedText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  asyncAlertBadgeFinishedMutedText: {
    color: COLORS.textMuted,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  asyncGameSubtitle: {
    color: COLORS.text,
    fontSize: 13,
    letterSpacing: 0.3,
  },
  asyncGameSubtitleMuted: {
    color: COLORS.textMuted,
    fontStyle: 'italic',
  },
  asyncGameCardLoader: {
    marginTop: 8,
    alignSelf: 'flex-start',
  },
  asyncGamesSectionLoader: {
    marginVertical: 16,
    alignSelf: 'center',
  },
  gameCardName: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  gameCardPlayers: {
    color: COLORS.textMuted,
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 10,
  },
  gameCardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  gameCardTurn: {
    color: COLORS.text,
    fontSize: 13,
    letterSpacing: 0.5,
  },
  yourTurnBadge: {
    color: COLORS.accent,
    fontWeight: '600',
  },
  gameCardOutcome: {
    color: COLORS.textMuted,
    fontSize: 12,
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  backButton: {
    alignSelf: 'flex-start',
    paddingVertical: 8,
    paddingRight: 12,
  },
  createNavRow: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
    marginBottom: 8,
    overflow: 'visible',
  },
  createNavMenuButton: {
    position: 'relative',
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'visible',
  },
  backButtonPressed: {
    opacity: 0.7,
  },
  backButtonText: {
    color: COLORS.accent,
    fontSize: 16,
    letterSpacing: 0.5,
  },
  section: {
    marginBottom: 24,
  },
  label: {
    color: COLORS.textMuted,
    fontSize: 12,
    letterSpacing: 2,
    textTransform: 'uppercase',
    marginBottom: 10,
  },
  input: {
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 8,
    color: COLORS.text,
    fontSize: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    letterSpacing: 0.5,
  },
  hint: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 8,
    fontStyle: 'italic',
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  stepperButton: {
    width: 48,
    height: 48,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperPressed: {
    backgroundColor: COLORS.accentDim,
  },
  stepperSymbol: {
    color: COLORS.accent,
    fontSize: 24,
    lineHeight: 28,
  },
  stepperDisabled: {
    color: COLORS.border,
  },
  stepperValueBox: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    backgroundColor: COLORS.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  stepperValue: {
    color: COLORS.text,
    fontSize: 28,
    fontWeight: '300',
    letterSpacing: 2,
  },
  stepperHint: {
    color: COLORS.textMuted,
    fontSize: 11,
    letterSpacing: 1,
    marginTop: 2,
  },
  slotList: {
    gap: 10,
  },
  slotRow: {
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 8,
    padding: 12,
    gap: 10,
  },
  slotHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  slotNumber: {
    color: COLORS.textMuted,
    fontSize: 11,
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  slotLabel: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '500',
    letterSpacing: 0.5,
  },
  slotTypeToggle: {
    flexDirection: 'row',
    gap: 6,
  },
  slotTypeChip: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.background,
  },
  slotTypeChipSelected: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accent,
  },
  slotTypeChipPressed: {
    borderColor: COLORS.textMuted,
  },
  slotTypeChipText: {
    color: COLORS.textMuted,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  slotTypeChipTextSelected: {
    color: COLORS.accent,
  },
  openSeatLabel: {
    color: COLORS.textMuted,
    fontSize: 14,
    letterSpacing: 0.3,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  fillModeHint: {
    color: COLORS.textMuted,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 10,
  },
  slotNameInput: {
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 6,
    color: COLORS.text,
    fontSize: 14,
    paddingHorizontal: 10,
    paddingVertical: 8,
    letterSpacing: 0.3,
  },
  friendPickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  friendPickerSelect: {
    flex: 1,
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  friendPickerSelectPressed: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentDim,
  },
  friendPickerSelectedText: {
    color: COLORS.text,
    fontSize: 14,
    letterSpacing: 0.3,
  },
  friendPickerPlaceholderText: {
    color: COLORS.textMuted,
    fontSize: 14,
    letterSpacing: 0.3,
    fontStyle: 'italic',
  },
  friendPickerClearButton: {
    width: 32,
    height: 32,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.background,
    alignItems: 'center',
    justifyContent: 'center',
  },
  friendPickerClearButtonPressed: {
    borderColor: COLORS.textMuted,
    opacity: 0.8,
  },
  friendPickerClearText: {
    color: COLORS.textMuted,
    fontSize: 14,
    lineHeight: 16,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  friendPickerModalCard: {
    width: '100%',
    maxWidth: 340,
    maxHeight: '70%',
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 16,
  },
  friendPickerModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  friendPickerModalTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    marginRight: 12,
  },
  friendPickerModalTitle: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  friendPickerModalClose: {
    color: COLORS.textMuted,
    fontSize: 18,
    lineHeight: 20,
  },
  friendPickerEmptyState: {
    alignItems: 'center',
    gap: 16,
    paddingVertical: 12,
  },
  friendPickerEmptyText: {
    color: COLORS.textMuted,
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  friendPickerGoButton: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: COLORS.accentDim,
    borderWidth: 1,
    borderColor: COLORS.accent,
  },
  friendPickerGoButtonPressed: {
    opacity: 0.85,
  },
  friendPickerGoButtonText: {
    color: COLORS.accent,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  friendPickerList: {
    maxHeight: 320,
  },
  friendPickerListRow: {
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.background,
    marginBottom: 8,
  },
  friendPickerListRowPressed: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentDim,
  },
  friendPickerListRowText: {
    color: COLORS.text,
    fontSize: 15,
    letterSpacing: 0.3,
  },
  slotActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
  },
  addPlayerButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.accent,
    alignItems: 'center',
  },
  addPlayerButtonPressed: {
    backgroundColor: COLORS.accentDim,
  },
  addPlayerButtonDisabled: {
    borderColor: COLORS.border,
    opacity: 0.5,
  },
  addPlayerButtonText: {
    color: COLORS.accent,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 1,
  },
  addPlayerButtonTextDisabled: {
    color: COLORS.border,
  },
  removePlayerButton: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  removePlayerButtonPressed: {
    borderColor: COLORS.textMuted,
  },
  removePlayerButtonText: {
    color: COLORS.textMuted,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  gameTypeRow: {
    flexDirection: 'row',
    gap: 10,
  },
  gameTypeTab: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gameTypeTabSelected: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accent,
  },
  gameTypeTabPressed: {
    borderColor: COLORS.textMuted,
  },
  gameTypeTabTitle: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    letterSpacing: 0.3,
  },
  gameTypeTabTitleSelected: {
    color: COLORS.accent,
  },
  gameTypeTabBadge: {
    marginTop: 2,
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: '600',
    textAlign: 'center',
    letterSpacing: 0.2,
  },
  gameTypeTabBadgeSelected: {
    color: COLORS.accent,
  },
  playModeRow: {
    flexDirection: 'row',
    gap: 10,
  },
  playModeCard: {
    flex: 1,
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  playModeCardSelected: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accent,
  },
  playModeCardPressed: {
    borderColor: COLORS.textMuted,
  },
  playModeTitle: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  playModeTitleSelected: {
    color: COLORS.accent,
  },
  playModeSubtitle: {
    color: COLORS.textMuted,
    fontSize: 11,
    marginTop: 6,
    lineHeight: 15,
    letterSpacing: 0.3,
  },
  playModeSubtitleSelected: {
    color: COLORS.text,
  },
  mapSizeRow: {
    gap: 10,
  },
  mapTypeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  mapTypeSelectWrap: {
    flex: 1,
    position: 'relative',
    justifyContent: 'center',
  },
  mapTypeSelectChevron: {
    position: 'absolute',
    right: 14,
    color: COLORS.textMuted,
    fontSize: 14,
  },
  mapTypePreview: {
    width: MAP_TYPE_FIELD_HEIGHT,
    height: MAP_TYPE_FIELD_HEIGHT,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.panel,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  mapTypeEstimate: {
    marginTop: 6,
    color: COLORS.textMuted,
    fontSize: 12,
    lineHeight: 16,
  },
  visibilityRow: {
    flexDirection: 'row',
    gap: 8,
  },
  settingLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 10,
  },
  settingLabel: {
    color: COLORS.textMuted,
    fontSize: 12,
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  settingHelpButton: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingHelpButtonOpen: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentDim,
  },
  settingHelpMark: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: '700',
    lineHeight: 13,
  },
  settingHelpMarkOpen: {
    color: COLORS.accent,
  },
  settingHelpTooltip: {
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 10,
    gap: 6,
  },
  settingHelpLine: {
    color: COLORS.text,
    fontSize: 12,
    lineHeight: 16,
  },
  settingHelpOption: {
    fontWeight: '700',
  },
  mapSizeButton: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  mapSizeButtonSelected: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accent,
  },
  mapSizeButtonPressed: {
    borderColor: COLORS.textMuted,
  },
  mapSizeLabel: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '500',
    letterSpacing: 1,
  },
  mapSizeLabelSelected: {
    color: COLORS.accent,
  },
  mapSizeDetail: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 4,
    letterSpacing: 0.5,
  },
  mapSizeDetailSelected: {
    color: COLORS.text,
  },
  observerToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 12,
  },
  observerToggleLabels: {
    flex: 1,
  },
  observerToggleTitle: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  observerToggleSubtitle: {
    color: COLORS.textMuted,
    fontSize: 11,
    marginTop: 6,
    lineHeight: 15,
    letterSpacing: 0.3,
  },
  newCampaignButton: {
    flex: 1,
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  launchButton: {
    marginTop: 8,
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    paddingVertical: 16,
    alignItems: 'center',
  },
  debugSplitMapButton: {
    marginTop: 12,
    backgroundColor: '#4a6a8a',
  },
  launchButtonPressed: {
    opacity: 0.85,
  },
  launchButtonText: {
    color: COLORS.background,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: 3,
    textTransform: 'uppercase',
  },
  homeMenuButton: {
    position: 'absolute',
    top: 0,
    right: 0,
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'visible',
  },
  homeMenuButtonPressed: {
    opacity: 0.7,
  },
  homeMenuButtonText: {
    color: COLORS.textMuted,
    fontSize: 20,
    lineHeight: 24,
  },
  homeMenuModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
    justifyContent: 'flex-start',
    alignItems: 'flex-end',
    paddingTop: 56,
    paddingRight: 24,
  },
  homeMenuDropdown: {
    backgroundColor: COLORS.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    minWidth: 140,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 5,
  },
  homeMenuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 16,
    gap: 8,
  },
  homeMenuItemPressed: {
    backgroundColor: COLORS.accentDim,
  },
  homeMenuItemText: {
    color: COLORS.text,
    fontSize: 14,
    letterSpacing: 0.3,
  },
  homeMenuBadge: {
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    minWidth: 22,
    paddingHorizontal: 6,
    paddingVertical: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  homeMenuBadgeText: {
    color: COLORS.background,
    fontSize: 11,
    fontWeight: '700',
  },
  homeMenuButtonBadge: {
    position: 'absolute',
    top: -4,
    right: -4,
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    minWidth: 20,
    paddingHorizontal: 4,
    paddingVertical: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  homeMenuButtonBadgeText: {
    color: COLORS.background,
    fontSize: 10,
    fontWeight: '700',
  },
  homeMenuDivider: {
    height: 1,
    backgroundColor: COLORS.border,
  },
  refreshButtonBelowHeader: {
    marginTop: 12,
    alignSelf: 'flex-end',
    minWidth: 80,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: COLORS.accentDim,
    borderWidth: 1,
    borderColor: COLORS.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  refreshButtonBelowHeaderPressed: {
    opacity: 0.85,
  },
  refreshButtonBelowHeaderDisabled: {
    opacity: 0.7,
  },
  refreshButtonBelowHeaderText: {
    color: COLORS.accent,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
});
