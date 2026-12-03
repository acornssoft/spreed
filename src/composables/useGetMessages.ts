/**
 * SPDX-FileCopyrightText: 2025 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
	ComputedRef,
	InjectionKey,
	Ref,
} from 'vue'
import type { RouteLocation } from 'vue-router'
import type {
	ChatMessage,
	Conversation,
} from '../types/index.ts'
import type { PollingInstance } from '../utils/pollingOwnership.ts'

import { isCancel } from '@nextcloud/axios'
import { subscribe, unsubscribe } from '@nextcloud/event-bus'
import { t } from '@nextcloud/l10n'
import { computed, inject, nextTick, onBeforeUnmount, provide, ref, watch } from 'vue'
import { START_LOCATION, useRoute } from 'vue-router'
import { useStore } from 'vuex'
import { ATTENDEE, CHAT, MESSAGE } from '../constants.ts'
import { EventBus } from '../services/EventBus.ts'
import { useChatStore } from '../stores/chat.ts'
import { useChatExtrasStore } from '../stores/chatExtras.ts'
import { useGuestNameStore } from '../stores/guestName.ts'
import { useTokenStore } from '../stores/token.ts'
import { isAxiosErrorResponse } from '../types/guards.ts'
import { isChatRelayActiveFor, shouldStartPollingImmediately } from '../utils/chatRelay.ts'
import { debugTimer } from '../utils/debugTimer.ts'
import { isFileShareMessage, tryLocalizeDeletedMessage, tryLocalizeSystemMessage } from '../utils/message.ts'
import { pollingOwnership } from '../utils/pollingOwnership.ts'
import { isEventForThread } from '../utils/threadEvent.ts'
import { getOngoingCallToken } from './useCallToken.ts'
import { useGetThreadId } from './useGetThreadId.ts'
import { useGetToken } from './useGetToken.ts'

type GetMessagesContext = {
	contextMessageId: Ref<number>
	loadingOldMessages: Ref<boolean>
	loadingNewMessages: Ref<boolean>
	isInitialisingMessages: Ref<boolean>
	isChatBeginningReached: ComputedRef<boolean>
	isChatEndReached: ComputedRef<boolean>

	getOldMessages: (token: string, includeLastKnown: boolean) => Promise<void>
	getNewMessages: (token: string, includeLastKnown: boolean) => Promise<void>
}

type VisualReadMarkerStore = {
	getters: { getVisualLastReadMessageId: (token: string, threadId?: number) => number | null }
	dispatch: (type: string, payload: { token: string, threadId: number, id: number }) => unknown
}

/**
 * acorns: スレッドの視覚既読(区切り線の位置)を未設定のときだけ設定する。
 * 既に設定済みならその値をそのまま返す(既読を進めても区切り線は開いた時点の位置で固定)
 *
 * @param store vuex store
 * @param token conversation token
 * @param threadId thread id
 * @param lastReadMessage the thread's last read message id known at this point (0 = untracked/unknown)
 * @return the visual last read message id to use as the initial view position (0 when none)
 */
export function pinThreadVisualLastReadMessageId(store: VisualReadMarkerStore, token: string, threadId: number, lastReadMessage: number): number {
	const existing = store.getters.getVisualLastReadMessageId(token, threadId)
	if (existing !== null) {
		return existing
	}
	if (lastReadMessage) {
		store.dispatch('setVisualLastReadMessageId', { token, threadId, id: lastReadMessage })
		return lastReadMessage
	}
	return 0
}

/**
 * acorns: 同一会話内の route 変更(ハッシュ・threadId)をこのインスタンスが処理すべきか。
 * URL に threadId があるときはペイン(threadId 一致)が担当、無いときはメイン(0)が担当。
 * メインが通知リンクの #message_M(スレッド返信)をチャンネルで探しにいくのを防ぐ
 *
 * @param ownThreadId this instance's threadId (0 = channel)
 * @param routeThreadId threadId from the URL query (0 = none)
 */
export function shouldHandleRouteChange(ownThreadId: number, routeThreadId: number): boolean {
	return ownThreadId === routeThreadId
}

/**
 * acorns: この route 変更がスレッドペインの開閉(URL の threadId 変化)によるもので
 * このインスタンスが無視すべきか。メイン(サイドバーでない)インスタンスは threadId の
 * 変化を無視する — ペインの開閉はメインの表示位置に関係なく、従来はここで
 * contextMessageId が lastReadMessage/末尾にリセットされスクロールしていた。
 * hash だけの変化(ChatView.scrollToBottom / 通知リンク)は threadId が変わらないので処理する。
 * サイドバーの ChatView(通話中タブ・スレッドペイン)は自分の threadId が実際に変わるので処理する。
 *
 * @param isSidebar whether this instance is a sidebar ChatView
 * @param fromThreadId threadId in the previous URL (0 = none)
 * @param toThreadId threadId in the new URL (0 = none)
 */
export function shouldIgnoreThreadPaneToggle(isSidebar: boolean, fromThreadId: number, toThreadId: number): boolean {
	return !isSidebar && fromThreadId !== toThreadId
}

const GET_MESSAGES_CONTEXT_KEY: InjectionKey<GetMessagesContext> = Symbol.for('GET_MESSAGES_CONTEXT')

let pollingTimeout: ReturnType<typeof setTimeout> | undefined
let pollingErrorTimeout = 1_000
let chatRelaySupported: boolean | null = null
let fallbackPollInterval: ReturnType<typeof setInterval> | undefined

/**
 * Composable to provide control logic for fetching messages list
 *
 * @param [options] options object
 * @param [options.isSidebar] whether this instance is a sidebar ChatView.
 * acorns: `inject('chatView:isSidebar')` は使わない — provide した値は
 * 同一 setup 内(= 自分自身)からは inject できず常に既定値になるため
 */
export function useGetMessagesProvider(options?: { isSidebar?: boolean }) {
	// acorns: スレッドペイン開閉の route 変更をメインが無視する判定に使う
	const isSidebar = options?.isSidebar ?? false
	const store = useStore()
	const route = useRoute()
	const chatStore = useChatStore()
	const chatExtrasStore = useChatExtrasStore()
	const guestNameStore = useGuestNameStore()

	const currentToken = useGetToken()
	const contextThreadId = useGetThreadId()
	const tokenStore = useTokenStore()
	/**
	 * acorns: この会話の新着が chat-relay で届くか(通話中に別の会話を表示しているときは届かない)
	 *
	 * @param token 会話
	 */
	const relayActive = (token: string) => isChatRelayActiveFor(chatRelaySupported, token, tokenStore.signalingToken)
	// acorns: このインスタンスの登録簿エントリ。所有者になったら pollNewMessages を始める
	const pollingInstance: PollingInstance = {
		id: Symbol('useGetMessages'),
		getThreadId: () => contextThreadId.value,
		start: () => {
			if (currentToken.value && !isInitialisingMessages.value) {
				pollNewMessages(currentToken.value)
			}
			// 初期化中なら handleStartGettingMessagesPreconditions の末尾が所有者判定付きで開始する
		},
	}
	/**
	 * 所有者か(トークン単位の副作用を行ってよいか)
	 *
	 * @param token conversation token(省略時は現在のトークン)
	 */
	function isPollingOwner(token = currentToken.value) {
		return pollingOwnership.isOwner(token, pollingInstance)
	}
	// acorns: このインスタンスが登録簿に登録した会話。登録解除はこの値で行う。
	// 会話の切り替えと同じ描画で unmount されると、下の watch は呼ばれないまま止められ、
	// onBeforeUnmount の時点で currentToken は切り替え先を指している。その値で解除すると
	// 元の会話に登録が残り、開き直した ChatView が所有者になれない(新着が再読み込みまで来ない)
	let registeredToken = ''
	/** Conversation object by currentToken ref. If required in an async context, store getter should be used instead */
	const currentConversation = computed<Conversation | undefined>(() => store.getters.conversation(currentToken.value))
	const isInLobby = computed<boolean>(() => store.getters.isInLobby)

	const contextMessageId = ref<number>(0)
	const loadingOldMessages = ref(false)
	const loadingNewMessages = ref(false)
	const isInitialisingMessages = ref(true)
	const stopFetchingOldMessages = ref(false)
	// acorns: 閉じる途中のペイン(URL の threadId が 0 になった直後、unmount 前)が
	// チャンネルの route-change を処理してメインのコンテキスト取得をキャンセルしないようにする
	let isUnmounted = false

	/**
	 * Returns whether the current participant is a participant of current conversation.
	 */
	const isParticipant = computed<boolean>(() => {
		if (!currentConversation.value) {
			return false
		}

		return !!store.getters.findParticipant(currentToken.value, currentConversation.value)?.attendeeId
	})

	const isChatBeginningReached = computed(() => {
		if (stopFetchingOldMessages.value) {
			return true
		}
		const firstKnownMessageId = chatStore.getFirstKnownId(currentToken.value, { messageId: contextMessageId.value, threadId: contextThreadId.value })
		const firstKnownMessage = store.getters.message(currentToken.value, firstKnownMessageId) as ChatMessage | undefined
		if (!firstKnownMessage) {
			// Do not block attempts to fetch history inside each block
			return false
		}

		if (contextThreadId.value) {
			// If threadId is set, we should check if the first message is from the thread
			return firstKnownMessage.id === contextThreadId.value
		}

		return firstKnownMessage.messageType === MESSAGE.TYPE.SYSTEM
			&& ['conversation_created', 'history_cleared'].includes(firstKnownMessage.systemMessage)
	})

	const conversationLastMessageId = computed<number>(() => {
		if (contextThreadId.value) {
			const threadInfo = chatExtrasStore.threads[currentToken.value]?.[contextThreadId.value]
			// If threadId is set, we should compare with last message from the thread
			if (threadInfo) {
				return threadInfo.last?.id ?? contextThreadId.value
			}
		}

		if (currentConversation.value?.lastMessage && 'id' in currentConversation.value.lastMessage) {
			return currentConversation.value.lastMessage.id
		}

		// Federated conversations do not provide lastMessage.id, fallback to last known message
		return chatStore.getLastKnownId(currentToken.value, { threadId: contextThreadId.value })
	})

	const isChatEndReached = computed(() => {
		if (!currentConversation.value || !currentConversation.value.lastMessage) {
			// Do not block attempts to fetch new messages inside each block
			return false
		}

		const lastKnownMessageId = chatStore.getLastKnownId(currentToken.value, { messageId: contextMessageId.value, threadId: contextThreadId.value })

		return lastKnownMessageId >= conversationLastMessageId.value
	})

	watch(
		[currentToken, () => isParticipant.value && !isInLobby.value],
		([newToken, canGetMessages], [oldToken, _oldCanGetMessages]) => {
			if (route.name === START_LOCATION.name) { // Direct object comparison does not work
				// Skip potential initial check to ensure route is available
				return
			}
			if (oldToken && oldToken !== newToken) {
				// acorns: 旧トークンの in-flight リクエストを自分で止める(requestId 化で他者が止められなくなった回帰の修正。
				// 遅れて解決すると preconditions の続きが走り isInitialisingMessages を false に落としてしまう)
				store.dispatch('cancelGetMessageContext', { requestIdPrefix: oldToken })
				store.dispatch('cancelFetchMessages', { requestIdPrefix: oldToken })
				// acorns: 所有者だったときだけポーリングを止める(登録解除で残りが引き継ぐ)
				if (isPollingOwner(oldToken)) {
					store.dispatch('cancelPollNewMessages', { requestId: oldToken })
					// acorns: 通話中はシグナリングが通話の会話に残り hello が再送されないので、判定を消さない
					if (!getOngoingCallToken(store)) {
						chatRelaySupported = null
					}
					clearInterval(fallbackPollInterval)
				}
				pollingOwnership.unregister(oldToken, pollingInstance)
				registeredToken = ''
			}

			if (newToken && canGetMessages) {
				// acorns: register が所有者選出で start() を即呼ぶので、先に初期化中フラグを立てて
				// start を no-op にする(実際のポーリング開始は preconditions 末尾の所有者判定付きの箇所)
				isInitialisingMessages.value = true
				pollingOwnership.register(newToken, pollingInstance)
				registeredToken = newToken
				handleStartGettingMessagesPreconditions(newToken)
			} else if (newToken && isPollingOwner(newToken)) {
				store.dispatch('cancelPollNewMessages', { requestId: newToken })
			}

			/** Remove expired messages when joining a room */
			store.dispatch('removeExpiredMessages', { token: newToken })
		},
		{ immediate: true },
	)

	subscribe('networkOffline', handleNetworkOffline)
	subscribe('networkOnline', handleNetworkOnline)
	EventBus.on('route-change', onRouteChange)
	EventBus.on('set-context-id-to-bottom', setContextIdToBottom)
	EventBus.on('signaling-message-received', addMessageFromChatRelay)
	EventBus.on('signaling-supported-features', checkChatRelaySupport)
	EventBus.on('should-refresh-chat-messages', tryPollNewMessages)

	/** Every 30 seconds we remove expired messages from the store */
	// acorns: provider は ChatView ごとに作られるので interval id はモジュール変数に置かない
	// (別インスタンスの mount で上書きされると、先の unmount で clear できず interval が残る)
	const expirationInterval = setInterval(() => {
		store.dispatch('removeExpiredMessages', { token: currentToken.value })
	}, 30_000)

	onBeforeUnmount(() => {
		isUnmounted = true
		unsubscribe('networkOffline', handleNetworkOffline)
		unsubscribe('networkOnline', handleNetworkOnline)
		EventBus.off('route-change', onRouteChange)
		EventBus.off('set-context-id-to-bottom', setContextIdToBottom)
		EventBus.off('signaling-message-received', addMessageFromChatRelay)
		EventBus.off('signaling-supported-features', checkChatRelaySupport)
		EventBus.off('should-refresh-chat-messages', tryPollNewMessages)

		// acorns: 現在のトークンではなく、登録したときのトークンで後始末する(registeredToken の説明を参照)
		const token = registeredToken
		// acorns: 非所有者(右ペイン)の unmount で所有者(メイン)のポーリングを止めない
		if (isPollingOwner(token)) {
			store.dispatch('cancelPollNewMessages', { requestId: token })
			clearInterval(pollingTimeout)
			clearInterval(fallbackPollInterval)
		}
		clearInterval(expirationInterval)
		// 登録解除。自分が所有者なら残りのインスタンスが start() で引き継ぐ
		pollingOwnership.unregister(token, pollingInstance)
	})

	/**
	 * Parse hash string to get message id
	 *
	 * @param hash
	 */
	function getMessageIdFromHash(hash?: string): number | null {
		return (hash && hash.startsWith('#message_')) ? parseInt(hash.slice(9), 10) : null
	}

	/**
	 * Stop polling due to offline
	 */
	function handleNetworkOffline() {
		if (currentToken.value && isPollingOwner()) {
			console.debug('Canceling message request as we are offline')
			store.dispatch('cancelPollNewMessages', { requestId: currentToken.value })
		}
	}

	/**
	 * Resume polling, when back online
	 */
	function handleNetworkOnline() {
		if (currentToken.value && isPollingOwner()) {
			console.debug('Restarting polling of new chat messages')
			pollNewMessages(currentToken.value)
		}
	}

	/**
	 * Handle route changes to initialize chat or thread, and focus given message
	 *
	 * @param payload
	 * @param payload.from
	 * @param payload.to
	 */
	async function onRouteChange({ from, to }: { from: RouteLocation, to: RouteLocation }) {
		// acorns: 変更の反映(unmount)を待ってから判定する。閉じる途中のペインは処理しない。
		// `App.vue` の `router.afterEach` からの emit(route 反映後)を前提にしている。
		// `createMemoryRouter` 経路(`router.ts` の `beforeEach` emit)では unmount 前に
		// 解決するが、そこにはスレッドペインが無い
		await nextTick()
		if (isUnmounted) {
			return
		}

		// Reset blocker for fetching old messages
		stopFetchingOldMessages.value = false
		// Reset messages list to default view
		chatExtrasStore.setShowScheduledMessages(false)

		if (from.name !== 'conversation' || to.name !== 'conversation'
			|| from.params.token !== to.params.token || typeof to.params.token !== 'string') {
			// Only handle route changes within the same conversation
			return
		}

		const fromThreadId = from.query.threadId ? Number(from.query.threadId) : 0
		const toThreadId = to.query.threadId ? Number(to.query.threadId) : 0
		// acorns: ペインの開閉(threadId の変化)はメイン領域の表示位置に関係ない。
		// hash だけの変化(ChatView.scrollToBottom / 通知リンク)は従来どおり処理する
		if (shouldIgnoreThreadPaneToggle(isSidebar, fromThreadId, toThreadId)) {
			return
		}

		// acorns: URL の threadId と一致するインスタンスだけが処理する(§4.5)
		if (!shouldHandleRouteChange(contextThreadId.value, toThreadId)) {
			return
		}

		const focusMessageId = getMessageIdFromHash(to.hash)
		if (focusMessageId !== null) {
			// the hash is non-empty, need to focus/highlight another message
			contextMessageId.value = focusMessageId
		} else {
			const conversation: Conversation | undefined = store.getters.conversation(to.params.token)
			// try to focus last read message first, otherwise scroll to last known message in the most recent block store
			const hasLastReadMessageInContextBelow = conversation?.lastReadMessage && conversation.lastReadMessage > contextMessageId.value
				&& (!contextThreadId.value || chatStore.hasMessage(to.params.token, { messageId: conversation.lastReadMessage, threadId: contextThreadId.value }))

			contextMessageId.value = hasLastReadMessageInContextBelow
				? conversation.lastReadMessage
				: conversationLastMessageId.value
		}

		await checkContextAndFocusMessage(to.params.token, contextMessageId.value, contextThreadId.value, focusMessageId !== null)
	}

	/**
	 * Update contextMessageId to the last message in the conversation
	 *
	 * @param token
	 * @param messageId
	 * @param threadId
	 * @param highlight
	 * @param focus
	 */
	async function checkContextAndFocusMessage(token: string, messageId: number, threadId: number, highlight: boolean = false, focus: boolean = true) {
		if (!chatStore.hasMessage(token, { messageId, threadId })) {
			// message not found in the list, need to fetch it first
			await getMessageContext(token, messageId, threadId)
			// acorns: await 中に会話が切り替わっていたら抜ける。後続の状態更新は新トークン側に任せる
			if (currentToken.value !== token) {
				return
			}
		} else {
			const firstContextMessageId = chatStore.getFirstKnownId(token, { messageId, threadId })
			const nearestContextMessageId = chatStore.getNearestKnownContextId(token, { messageId, threadId })

			if (!nearestContextMessageId) {
				// current context is empty, need to fetch it first
				await getMessageContext(token, messageId, threadId)
				// acorns: await 中に会話が切り替わっていたら抜ける
				if (currentToken.value !== token) {
					return
				}
			} else if (nearestContextMessageId !== messageId) {
				// message to be shown does not belong to the current context, switch to nearest instead
				contextMessageId.value = nearestContextMessageId
				messageId = nearestContextMessageId
			}

			if (messageId === firstContextMessageId || !chatStore.hasEnoughMessages(token, { messageId, threadId })) {
				// message is the first one in the block, try to get some messages above
				isInitialisingMessages.value = true
				await getOldMessages(token, false, { messageId, threadId })
				// acorns: await 中に会話が切り替わっていたら抜ける(isInitialisingMessages を戻すのは新トークン側の仕事)
				if (currentToken.value !== token) {
					return
				}
				isInitialisingMessages.value = false
			}
		}

		// acorns: ここまでの await で会話が切り替わっていたら、旧トークン宛の focus-message を emit しない
		if (currentToken.value !== token) {
			return
		}

		if (focus) {
			// need some delay (next tick is too short) to be able to run
			// after the browser's native "scroll to anchor" from the hash
			window.setTimeout(() => {
				// acorns: setTimeout の待ち中に切り替わっている可能性もある
				if (currentToken.value !== token) {
					return
				}
				EventBus.emit('focus-message', { messageId, highlight, threadId: contextThreadId.value })
			}, 2)
		}
	}

	/**
	 * Update contextMessageId to the last message in the conversation
	 *
	 * @param payload event payload
	 * @param payload.threadId acorns: target threadId (undefined = broadcast)
	 */
	async function setContextIdToBottom(payload: { threadId?: number } | void) {
		// acorns: 別スレッド宛のイベントは無視(§4.6)
		if (!isEventForThread(payload?.threadId, contextThreadId.value)) {
			return
		}
		contextMessageId.value = conversationLastMessageId.value
		await checkContextAndFocusMessage(currentToken.value, contextMessageId.value, contextThreadId.value, false, false)
	}

	/**
	 * Initialize chat context borders and start fetching messages
	 *
	 * @param token token of conversation where a method was called
	 */
	async function handleStartGettingMessagesPreconditions(token: string) {
		// prevent sticky mode before we have loaded anything
		isInitialisingMessages.value = true

		// Start from message hash or unread marker
		// acorns: メイン(threadId=0)が URL に threadId を持って mount された直後(通知リンク)はハッシュを無視する
		const routeThreadId = route.query.threadId ? Number(route.query.threadId) : 0
		const focusMessageId = shouldHandleRouteChange(contextThreadId.value, routeThreadId)
			? getMessageIdFromHash(route.hash)
			: null
		contextMessageId.value = focusMessageId !== null ? focusMessageId : currentConversation.value!.lastReadMessage

		if (!contextThreadId.value) {
			// acorns: チャンネルキーの区切り線はメイン領域だけが設定する(ペインがリセットしない)
			store.dispatch('setVisualLastReadMessageId', { token, id: currentConversation.value!.lastReadMessage })
		}

		if (contextThreadId.value) {
			// acorns: スレッド表示の初回オープンではスレッドの既読位置を区切り線に使う
			if (!chatExtrasStore.getThread(token, contextThreadId.value)) {
				await chatExtrasStore.fetchSingleThread(token, contextThreadId.value)
				// acorns: await 中に会話が切り替わっていたら抜ける。後続の状態更新は新トークン側に任せる
				if (currentToken.value !== token) {
					return
				}
			}
			const threadLastReadMessage = chatExtrasStore.getThread(token, contextThreadId.value)?.attendee.lastReadMessage ?? 0
			// 未設定のときだけ設定する。設定済み(updateThreadReadMarker が pin 済み等)ならその値を使う
			const visualLastReadMessageId = pinThreadVisualLastReadMessageId(store, token, contextThreadId.value, threadLastReadMessage)
			if (visualLastReadMessageId && focusMessageId === null) {
				// 未読の先頭から表示する
				contextMessageId.value = visualLastReadMessageId
			}
		}

		if (!chatStore.chatBlocks[token]) {
			try {
				// TODO id previously could be 0 in this place, need to block fetching the chat from beginning
				if (!contextMessageId.value) {
					throw new Error(`[DEBUG] spreed: context message ID is ${contextMessageId.value}`)
				}

				await getMessageContext(token, contextMessageId.value, contextThreadId.value)
			} catch (exception) {
				console.debug(exception)
			}

			// acorns: await 中に会話が切り替わっていたら抜ける(cancel されても catch で握り潰すため明示ガード)
			if (currentToken.value !== token) {
				return
			}

			// Checking after server response, compare to actual conversation in store
			const conversation: Conversation | undefined = store.getters.conversation(token)
			// If last message is not present in the initial context,
			// add it as most recent chat block to start long polling from it
			if (conversation?.lastMessage && 'id' in conversation.lastMessage
				&& !chatStore.hasMessage(token, { messageId: conversation.lastMessage.id })) {
				await store.dispatch('processMessage', { token, message: conversation.lastMessage })
				// acorns: await 中に会話が切り替わっていたら抜ける
				if (currentToken.value !== token) {
					return
				}
				chatStore.processChatBlocks(token, [conversation.lastMessage])
			}

			// Fallback for sensitive and federated conversations: if there is still no chat block created,
			// ensure polling starts at least from the last read message by the user
			if (!chatStore.chatBlocks[token]) {
				chatStore.chatBlocks[token] = [new Set([conversation!.lastReadMessage])]
			}
		} else {
			await checkContextAndFocusMessage(token, contextMessageId.value, contextThreadId.value, focusMessageId !== null)
			// acorns: await 中に会話が切り替わっていたら抜ける
			if (currentToken.value !== token) {
				return
			}
		}

		// acorns: ここまでのいずれかの await で会話が切り替わっていたら、isInitialisingMessages を
		// 新トークン側の true に戻させないよう return する
		if (currentToken.value !== token) {
			return
		}

		isInitialisingMessages.value = false

		// acorns: ポーリングの開始は所有者だけ(右ペインはコンテキスト取得のみ)
		if (!isPollingOwner(token)) {
			return
		}

		if (shouldStartPollingImmediately(chatRelaySupported, token, tokenStore.signalingToken)) {
			// Case: chat relay is confirmed to be supported / not supported from signaling hello message,
			// but polling was not immediately triggered (e.g, when received while context request is ongoing)
			// acorns: 未入室の会話(通話中に表示)は hello が来ないので待たずに始める
			await pollNewMessages(token)
			if (relayActive(token)) {
				// acorns: 通話の会話に戻ったとき。relay の取りこぼしに備えて 2 分ごとの取得を再開する
				restartFallbackPollNewMessages()
			}
		} else {
			// Fallback polling in case signaling does not work and we will never receive Hello message
			// chatRelaySupported is still null (signaling hello was not received yet)
			pollingTimeout = setTimeout(() => {
				if (chatRelaySupported) {
					return
				}
				pollNewMessages(token)
			}, 30_000)
		}
	}

	/**
	 * Fetches the messages of a conversation given the conversation token.
	 * Creates a long polling request for new messages.
	 *
	 * @param token token of conversation where a method was called
	 * @param messageId context messageId
	 * @param threadId context thread id
	 */
	async function getMessageContext(token: string, messageId: number, threadId: number) {
		isInitialisingMessages.value = true
		loadingOldMessages.value = true
		try {
			debugTimer.start(`${token} | get context`)
			// Make the request
			await store.dispatch('getMessageContext', {
				token,
				// If MESSAGE.CHAT_BEGIN_ID we need to get the context from the beginning
				// using 0 as the API does not support negative values
				// Get chat messages before last read message and after it
				messageId: messageId !== MESSAGE.CHAT_BEGIN_ID ? messageId : 0,
				threadId: threadId !== 0 ? threadId : undefined,
				// acorns: メイン(token:0)とスレッドペイン(token:threadId)でキャンセルを分離する
				requestId: `${token}:${threadId || 0}`,
				minimumVisible: CHAT.MINIMUM_VISIBLE,
			})
			debugTimer.end(`${token} | get context`, 'status 200')
		} catch (exception) {
			if (isCancel(exception)) {
				console.debug('The request has been canceled', exception)
				debugTimer.end(`${token} | get context`, 'cancelled')
				loadingOldMessages.value = false
				throw exception
			}

			if (isAxiosErrorResponse(exception) && exception.response?.status === 304) {
				// 304 - Not modified
				// Empty chat, no messages to load
				debugTimer.end(`${token} | get context`, 'status 304')
				store.dispatch('loadedMessagesOfConversation', { token })
				stopFetchingOldMessages.value = true
			}
		}
		loadingOldMessages.value = false
		isInitialisingMessages.value = false
	}

	/**
	 * Get messages history.
	 *
	 * @param token token of conversation where a method was called
	 * @param includeLastKnown Include or exclude the last known message in the response
	 * @param payload Optional payload to pass additional parameters (messageId, threadId)
	 * @param payload.messageId
	 * @param payload.threadId
	 */
	async function getOldMessages(token: string, includeLastKnown: boolean, payload?: { messageId?: number, threadId?: number }) {
		if (isChatBeginningReached.value) {
			// Beginning of the chat reached, no more messages to load
			return
		}
		// Make the request
		loadingOldMessages.value = true
		const lastKnownMessageId = payload?.messageId ?? chatStore.getFirstKnownId(token, { messageId: contextMessageId.value, threadId: contextThreadId.value })
		const threadId = payload?.threadId ?? contextThreadId.value !== 0 ? contextThreadId.value : undefined
		try {
			debugTimer.start(`${token} | fetch history`)
			await store.dispatch('fetchMessages', {
				token,
				lastKnownMessageId,
				includeLastKnown,
				lookIntoFuture: CHAT.FETCH_OLD,
				threadId,
				// acorns: メイン(token:0)とスレッドペイン(token:threadId)でキャンセルを分離する
				requestId: `${token}:${threadId || 0}`,
				minimumVisible: CHAT.MINIMUM_VISIBLE,
			})
			debugTimer.end(`${token} | fetch history`, 'status 200')
		} catch (exception) {
			if (isCancel(exception)) {
				debugTimer.end(`${token} | fetch history`, 'cancelled')
				console.debug('The request has been canceled', exception)
			}
			if (isAxiosErrorResponse(exception) && exception?.response?.status === 304) {
				// 304 - Not modified
				debugTimer.end(`${token} | fetch history`, 'status 304')
				stopFetchingOldMessages.value = true
			}
		}
		loadingOldMessages.value = false
	}

	/**
	 * Get messages history (for new messages).
	 *
	 * @param token token of conversation where a method was called
	 * @param includeLastKnown Include or exclude the last known message in the response
	 * @param payload Optional payload to pass additional parameters (messageId, threadId)
	 * @param payload.messageId
	 * @param payload.threadId
	 */
	async function getNewMessages(token: string, includeLastKnown: boolean, payload?: { messageId?: number, threadId?: number }) {
		if (isChatEndReached.value) {
			// End of the chat reached, do not conflict with polling
			return
		}

		const lastKnownMessageId = payload?.messageId ?? chatStore.getLastKnownId(token, { messageId: contextMessageId.value, threadId: contextThreadId.value })
		const pollingLastKnownMessageId = chatStore.getLastKnownId(token)
		// acorns: relay の効き目は会話ごと(通話中に表示した別の会話には届かない)
		if (!relayActive(token) && lastKnownMessageId === pollingLastKnownMessageId) {
			// Do not make parallel request with polling
			return
		}

		// Make the request
		loadingNewMessages.value = true
		const threadId = payload?.threadId ?? contextThreadId.value !== 0 ? contextThreadId.value : undefined
		try {
			debugTimer.start(`${token} | fetch history (new)`)
			await store.dispatch('fetchMessages', {
				token,
				lastKnownMessageId,
				threadId,
				includeLastKnown,
				lookIntoFuture: CHAT.FETCH_NEW,
				// acorns: メイン(token:0)とスレッドペイン(token:threadId)でキャンセルを分離する
				requestId: `${token}:${threadId || 0}`,
				minimumVisible: CHAT.MINIMUM_VISIBLE,
			})
			debugTimer.end(`${token} | fetch history (new)`, 'status 200')
		} catch (exception) {
			if (isCancel(exception)) {
				debugTimer.end(`${token} | fetch history (new)`, 'cancelled')
				console.debug('The request has been canceled', exception)
			}
			if (isAxiosErrorResponse(exception) && exception?.response?.status === 304) {
				// 304 - Not modified
				debugTimer.end(`${token} | fetch history (new)`, 'status 304')
			}
		}
		loadingNewMessages.value = false
	}

	/**
	 * Fetches the messages of a conversation given the conversation token.
	 * Creates a long polling request for new messages.
	 *
	 * @param token token of conversation where a method was called
	 */
	async function pollNewMessages(token: string) {
		// Check that the token has not changed
		if (currentToken.value !== token) {
			console.debug(`token has changed to ${currentToken.value}, breaking the loop for ${token}`)
			return
		}
		// acorns: 所有者でなければ回さない(引き継ぎ前に残っていたタイマー等からの呼び出し)
		if (!isPollingOwner(token)) {
			return
		}

		// If chat was previously opened, and messages were received via chat-relay,
		// start polling from last received by server message id
		const lastKnownMessageId = chatStore.getLastServerResponseId(token) ?? chatStore.getLastKnownId(token)

		// Make the request
		try {
			debugTimer.start(`${token} | long polling`)
			// TODO: move polling logic to the store and also cancel timers on cancel
			const response = await store.dispatch('pollNewMessages', {
				token,
				lastKnownMessageId,
				requestId: token,
				timeout: relayActive(token) ? 0 : undefined,
			})

			// acorns: await 中に所有者が替わった(会話切替/ペイン開閉)なら、新所有者の pollingTimeout を触らずに抜ける
			if (!isPollingOwner(token)) {
				return
			}

			chatStore.setLastServerResponseId(token, response.data.ocs.data
				.reduce((acc: number, message: ChatMessage) => {
					return message.id > acc ? message.id : acc
				}, lastKnownMessageId))

			pollingErrorTimeout = 1_000
			debugTimer.end(`${token} | long polling`, 'status 200')
		} catch (exception) {
			// acorns: await 中に所有者が替わったなら、新所有者の pollingTimeout を触らずに抜ける
			if (!isPollingOwner(token)) {
				return
			}

			if (isCancel(exception)) {
				debugTimer.end(`${token} | long polling`, 'cancelled')
				console.debug('The request has been canceled', exception)
				return
			}

			if (isAxiosErrorResponse(exception) && exception?.response?.status === 304) {
				debugTimer.end(`${token} | long polling`, 'status 304')
				// 304 - Not modified
				chatStore.setLastServerResponseId(token, lastKnownMessageId)
				// This is not an error, so reset error timeout and poll again
				pollingErrorTimeout = 1_000
				clearTimeout(pollingTimeout)
				if (relayActive(token)) {
					restartFallbackPollNewMessages()
					return
				}
				pollingTimeout = setTimeout(() => {
					pollNewMessages(token)
				}, 500)
				return
			}

			if (pollingErrorTimeout < 30_000) {
				// Delay longer after each error
				pollingErrorTimeout += 5_000
			}

			debugTimer.end(`${token} | long polling`, `status ${isAxiosErrorResponse(exception) ? exception?.response?.status : 'unknown'}`)
			console.debug('Error happened while getting chat messages. Trying again in %d seconds', pollingErrorTimeout / 1_000, exception)

			clearTimeout(pollingTimeout)
			if (relayActive(token)) {
				restartFallbackPollNewMessages()
				return
			}
			pollingTimeout = setTimeout(() => {
				pollNewMessages(token)
			}, pollingErrorTimeout)
			return
		}

		clearTimeout(pollingTimeout)
		if (relayActive(token)) {
			restartFallbackPollNewMessages()
			return
		}
		pollingTimeout = setTimeout(() => {
			pollNewMessages(token)
		}, 500)
	}

	/**
	 *
	 */
	function tryPollNewMessages() {
		if (!relayActive(currentToken.value)) {
			// the event is only relevant when chat relay is supported
			return
		}
		// acorns: ポーリングは所有者だけ
		if (!isPollingOwner()) {
			return
		}
		pollNewMessages(currentToken.value)
	}

	/**
	 * Check whether chat relay is supported
	 *
	 * @param features
	 */
	async function checkChatRelaySupport(features: string[]) {
		if (features.includes('chat-relay')) {
			chatRelaySupported = true
		} else {
			chatRelaySupported = false
		}

		// acorns: chatRelaySupported(モジュール変数)の代入は全員が行い、ポーリング開始は所有者だけ
		if (!isPollingOwner()) {
			return
		}

		if (!pollingTimeout) {
			// Context request is still ongoing
			return
		}
		// Once the history and Hello signaling message is received, starts looking for new messages.
		clearTimeout(pollingTimeout)
		await pollNewMessages(currentToken.value)
		restartFallbackPollNewMessages()
	}

	/**
	 * Start over the interval for fallback polling (chatRelaySupported only)
	 * Every 2 minutes perform fetch from last message given by server
	 */
	function restartFallbackPollNewMessages() {
		clearInterval(fallbackPollInterval)
		fallbackPollInterval = setInterval(fallbackPollNewMessages, 120_000)
	}

	/**
	 * Get messages history (fallback for chat-relay).
	 */
	async function fallbackPollNewMessages() {
		// acorns: 旧所有者のゾンビ interval からの発火を防ぐ(fetch は所有者だけ)
		if (!isPollingOwner()) {
			return
		}
		const token = currentToken.value
		const lastKnownMessageId = chatStore.getLastServerResponseId(token)
		if (!lastKnownMessageId || !token) {
			return
		}

		// Make the request
		try {
			const response = await store.dispatch('fetchMessages', {
				token,
				lastKnownMessageId,
				includeLastKnown: false,
				lookIntoFuture: CHAT.FETCH_NEW,
				// acorns: フォールバックポーリング専用の requestId で他の取得とキャンセルを分離する
				requestId: `${token}:fallback`,
				minimumVisible: 0, // handle as many as server gives
			})

			chatStore.setLastServerResponseId(token, response.data.ocs.data.reduce((acc: number, message: ChatMessage) => {
				return message.id > acc ? message.id : acc
			}, lastKnownMessageId))
		} catch (exception) {
			if (isCancel(exception)) {
				console.debug('The request has been canceled', exception)
			}
			if (isAxiosErrorResponse(exception) && exception?.response?.status === 304) {
				// 304 - Not modified
			}
		}
	}

	/**
	 * Chat relay sends one message at a time, we update our stores directly
	 *
	 * @param payload - signaling event payload
	 * @param payload.token - conversation token, where event was sent
	 * @param payload.message - chat message from the event
	 * @param [payload.lastCommonReadMessage] - optional last common read marker
	 */
	function addMessageFromChatRelay(payload: { token: string, message: ChatMessage, lastCommonReadMessage?: number }) {
		if (!chatRelaySupported) {
			// chat relay is not supported, ignore the message
			return
		}
		// acorns: relay メッセージの取り込みは所有者だけ(非所有者はストアを二重更新しない)
		if (!isPollingOwner()) {
			return
		}

		const { token, message, lastCommonReadMessage } = payload
		if (token !== currentToken.value) {
			// Guard: Message is for another conversation
			// e.g., user switched conversation while messages were in-flight
			return
		}

		if ([ATTENDEE.ACTOR_TYPE.GUESTS, ATTENDEE.ACTOR_TYPE.EMAILS].includes(message.actorType)) {
			// update guest display names cache
			// force in case the display name has changed since
			// the last fetch
			guestNameStore.addGuestName(message, { noUpdate: false })
		}

		const conversation: Conversation | undefined = store.getters.conversation(token)
		// Attempt to localize non-system messages
		if (message.systemMessage !== '' && conversation) {
			try {
				message.message = tryLocalizeSystemMessage(message, conversation)
			} catch (exception) {
				tryPollNewMessages()
				return
			}
		}

		// Attempt to localize deleted messages
		if (message.systemMessage === MESSAGE.SYSTEM_TYPE.MESSAGE_DELETED && conversation
			&& 'parent' in message && message.parent && 'message' in message.parent) {
			try {
				message.parent.message = tryLocalizeDeletedMessage(message.parent, conversation)
			} catch (exception) {
				tryPollNewMessages()
				return
			}
		}

		// FIXME Patch for file uploads: messageParameters['file']['path'] and messageParameters['file']['link'] do not match server request
		// Additionally check messages and system messages with parent
		if (isFileShareMessage(message) || (message.parent && 'messageParameters' in message.parent && isFileShareMessage(message.parent))) {
			tryPollNewMessages()
			return
		}

		// Patch for federated conversations: disable unsupported file shares
		if (conversation?.remoteServer && isFileShareMessage(message)
			&& [MESSAGE.TYPE.COMMENT, MESSAGE.TYPE.VOICE_MESSAGE, MESSAGE.TYPE.RECORD_VIDEO, MESSAGE.TYPE.RECORD_AUDIO].includes(message.messageType)) {
			message.message = '*' + t('spreed', 'File shares are currently not supported in federated conversations') + '*'
			delete message.messageParameters.file
		}

		chatStore.processChatBlocks(token, [message], { mergeBy: chatStore.getLastKnownId(token) })
		store.dispatch('processMessage', { token, message, fromRealtime: true })
		if (lastCommonReadMessage !== undefined) {
			// do not compare with conversation.lastCommonReadMessage
			// value from signaling is actual, but not incremental (can be lesser or equal 0)
			store.dispatch('updateLastCommonReadMessage', { token, lastCommonReadMessage })
		}
	}

	provide(GET_MESSAGES_CONTEXT_KEY, {
		contextMessageId,
		loadingOldMessages,
		loadingNewMessages,
		isInitialisingMessages,
		isChatBeginningReached,
		isChatEndReached,

		getOldMessages,
		getNewMessages,
	})
}

/**
 * Composable to inject control logic for fetching messages list in the component
 */
export function useGetMessages() {
	return inject(GET_MESSAGES_CONTEXT_KEY)!
}
