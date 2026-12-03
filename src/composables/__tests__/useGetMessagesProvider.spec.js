/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { flushPromises, mount } from '@vue/test-utils'
import { cloneDeep } from 'es-toolkit'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, provide } from 'vue'
import { createStore, useStore } from 'vuex'
import router from '../../__mocks__/router.js'
import { ATTENDEE } from '../../constants.ts'
import {
	fetchMessages,
	getMessageContext,
	getSingleThreadForConversation,
	pollNewMessages,
} from '../../services/messagesService.ts'
import storeConfig from '../../store/storeConfig.js'
import { useActorStore } from '../../stores/actor.ts'
import { generateOCSErrorResponse, generateOCSResponse } from '../../test-helpers.js'
import { useGetMessagesProvider } from '../useGetMessages.ts'
import { THREAD_ID_INJECTION_KEY, useRouteThreadId } from '../useGetThreadId.ts'
import { useGetToken } from '../useGetToken.ts'

vi.mock('../../services/messagesService.ts', () => ({
	deleteMessage: vi.fn(),
	editMessage: vi.fn(),
	updateLastReadMessage: vi.fn(),
	fetchMessages: vi.fn(),
	getSingleThreadForConversation: vi.fn(),
	getMessageContext: vi.fn(),
	pollNewMessages: vi.fn(),
	postNewMessage: vi.fn(),
	postRichObjectToConversation: vi.fn(),
}))

// pinia のストア(chat / chatExtras など)はコンポーネントの外でも useStore() を呼ぶので、テスト用のストアを返させる
vi.mock('vuex', async () => {
	const vuex = await vi.importActual('vuex')
	return {
		...vuex,
		useStore: vi.fn(),
	}
})

// acorns: 実物の useGetMessagesProvider・vuex ストア・pinia ストアを動かし、HTTP の層だけを差し替える。
// 登録簿(pollingOwnership)はモジュール単一なので、テストごとに別の会話トークンを使う
describe('useGetMessagesProvider (acorns: 新着取得の担当の解除)', () => {
	const LAST_MESSAGE_ID = 100
	const THREAD_ID = 90

	let store
	let wrapper

	/**
	 * @param {string} token 会話
	 * @param {number} id メッセージ id
	 */
	function makeMessage(token, id) {
		return {
			id,
			token,
			actorType: ATTENDEE.ACTOR_TYPE.USERS,
			actorId: 'someone',
			actorDisplayName: 'Someone',
			timestamp: id,
			systemMessage: '',
			messageType: 'comment',
			message: `message ${id}`,
			messageParameters: {},
			reactions: {},
		}
	}

	/**
	 * 自分が参加者である会話をストアに置く
	 *
	 * @param {string} token 会話
	 */
	function addConversation(token) {
		store.dispatch('addConversation', {
			token,
			type: 2,
			attendeeId: 1,
			actorType: ATTENDEE.ACTOR_TYPE.USERS,
			actorId: 'me',
			lastReadMessage: LAST_MESSAGE_ID,
			lastMessage: makeMessage(token, LAST_MESSAGE_ID),
			unreadMessages: 0,
			unreadMention: false,
		})
	}

	/**
	 * その会話に対して新着の取得(long-poll)を始めた回数
	 *
	 * @param {string} token 会話
	 */
	function pollCountFor(token) {
		return pollNewMessages.mock.calls.filter(([params]) => params.token === token).length
	}

	/**
	 * @param {string} token 会話
	 * @param {number} [threadId] URL の threadId(右ペインを開く)
	 */
	async function goTo(token, threadId) {
		await router.push({ name: 'conversation', params: { token }, query: threadId ? { threadId } : {} })
		await flushPromises()
	}

	/** メイン領域の ChatView 相当(MainView と同じく threadId 0 を provide する) */
	const MainChat = defineComponent({
		setup() {
			provide(THREAD_ID_INJECTION_KEY, computed(() => 0))
			useGetMessagesProvider()
			return () => h('div')
		},
	})

	/** 右ペインの ChatView 相当(threadId は URL から読む) */
	const ThreadPane = defineComponent({
		setup() {
			useGetMessagesProvider({ isSidebar: true })
			return () => h('div')
		},
	})

	beforeEach(() => {
		setActivePinia(createPinia())
		const actorStore = useActorStore()
		actorStore.actorId = 'me'
		actorStore.userId = 'me'
		actorStore.actorType = ATTENDEE.ACTOR_TYPE.USERS

		store = createStore(cloneDeep(storeConfig))
		useStore.mockReturnValue(store)

		getMessageContext.mockImplementation(({ token }) => Promise.resolve(generateOCSResponse({
			payload: Array.from({ length: 30 }, (_, i) => makeMessage(token, LAST_MESSAGE_ID - 29 + i)),
		})))
		fetchMessages.mockRejectedValue(generateOCSErrorResponse({ status: 304 }))
		getSingleThreadForConversation.mockImplementation((token, threadId) => Promise.resolve(generateOCSResponse({
			payload: {
				thread: { id: threadId, roomToken: token, title: 'thread', lastMessageId: LAST_MESSAGE_ID, lastActivity: 1, numReplies: 1 },
				attendee: { notificationLevel: 0, lastReadMessage: LAST_MESSAGE_ID, unreadMessages: 0 },
				first: null,
				last: null,
			},
		})))
		// long-poll は応答が来ないまま待ち続ける
		pollNewMessages.mockImplementation(() => new Promise(() => {}))
	})

	afterEach(() => {
		wrapper?.unmount()
		wrapper = undefined
		vi.clearAllMocks()
	})

	it('メインの ChatView が居続ける普通の切り替えでは、元の会話へ戻ると新着の取得を始める', async () => {
		const FIRST = 'FIRSTTOKEN0'
		const SECOND = 'SECONDTOKEN0'
		await goTo(FIRST)
		addConversation(FIRST)
		addConversation(SECOND)
		wrapper = mount(MainChat, { global: { plugins: [router, store] } })
		await flushPromises()
		expect(pollCountFor(FIRST)).toBe(1)

		await goTo(SECOND)
		await goTo(FIRST)

		expect(pollCountFor(FIRST)).toBe(2)
	})

	it('通話の会話へ戻ってメインの ChatView が消えたあと、見ていた会話を開き直すと新着の取得を始める', async () => {
		const CALL = 'CALLTOKEN1'
		const OTHER = 'OTHERTOKEN1'
		// MainView の `<ChatView v-else-if="!isInCall" />` 相当: 通話の会話を表示しているあいだはメインを出さない
		const Host = defineComponent({
			setup() {
				const token = useGetToken()
				return () => token.value === CALL ? h('div') : h(MainChat)
			},
		})
		await goTo(OTHER)
		addConversation(CALL)
		addConversation(OTHER)
		wrapper = mount(Host, { global: { plugins: [router, store] } })
		await flushPromises()
		expect(pollCountFor(OTHER)).toBe(1)

		// 通話の会話へ戻る: 会話の切り替えと同じ描画でメインの ChatView が unmount される
		await goTo(CALL)
		// 見ていた会話を開き直す: 新しいメインの ChatView が mount される
		await goTo(OTHER)

		expect(pollCountFor(OTHER)).toBe(2)
	})

	// メインは常に居て、URL に threadId があるあいだだけ右ペインが居る。
	// ペインの unmount とメインの会話切り替え(watch)のどちらが先に走るかは、コンポーネントの生成順で決まる
	describe.each([
		{
			order: 'ペインの unmount が先',
			token: 'A',
			// ペインを出し分ける親(ルート)の再描画が、メインの watch より先に走る
			makeHost: () => defineComponent({
				setup() {
					const routeThreadId = useRouteThreadId()
					return () => [h(MainChat), routeThreadId.value ? h(ThreadPane) : null]
				},
			}),
		},
		{
			order: 'メインの会話切り替えが先',
			token: 'B',
			// ペインを出し分ける親がメインより後に作られるので、メインの watch が先に走り、
			// ペインは unmount の直前にいったん所有者へ繰り上がる
			makeHost: () => {
				const PaneSlot = defineComponent({
					setup() {
						const routeThreadId = useRouteThreadId()
						return () => routeThreadId.value ? h(ThreadPane) : h('div')
					},
				})
				return defineComponent({
					setup() {
						return () => [h(MainChat), h(PaneSlot)]
					},
				})
			},
		},
	])('スレッドのペインを開いたまま別の会話へ移る($order)', ({ token, makeHost }) => {
		it('元の会話へ戻ると新着の取得を始める', async () => {
			const FIRST = `FIRSTTOKEN2${token}`
			const SECOND = `SECONDTOKEN2${token}`
			await goTo(FIRST)
			addConversation(FIRST)
			addConversation(SECOND)
			wrapper = mount(makeHost(), { global: { plugins: [router, store] } })
			await flushPromises()
			expect(pollCountFor(FIRST)).toBe(1)

			// スレッドのペインを開く
			await goTo(FIRST, THREAD_ID)
			// ペインを開いたまま別の会話へ移る: 会話の切り替えと同じ描画でペインが unmount される
			await goTo(SECOND)
			// 元の会話へ戻る
			await goTo(FIRST)

			expect(pollCountFor(FIRST)).toBe(2)
		})
	})
})
