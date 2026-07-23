const { Schema } = require('koishi')

const Config = Schema.object({
    openaiEndpoint: Schema.string()
        .description('OpenAI 兼容 API 地址')
        .default('https://api.openai.com/v1'),
    openaiApiKey: Schema.string()
        .role('secret')
        .description('OpenAI API Key'),
    openaiModel: Schema.string()
        .description('使用的模型名称，建议用小模型降低成本')
        .default('gpt-4o-mini'),
    temperature: Schema.number()
        .description('生成的温度')
        .min(0).max(2).default(0.3),
    minMessageLength: Schema.number()
        .description('少于该字数的消息不检测（避免误判纯表情/短回复）')
        .min(1).default(10),
    checkInterval: Schema.number()
        .description('同一用户两次检测的最短间隔（秒），防止 API 刷爆')
        .min(10).max(3600).default(60),
    leaderboardLimit: Schema.number()
        .description('排行榜显示人数')
        .min(1).max(50).default(10),
    autoDetect: Schema.boolean()
        .description('启用自动 AI 检测。关闭后只能通过回复"搬屎"手动记录')
        .default(true),
    triggerWords: Schema.array(String)
        .role('table')
        .description('手动触发词：回复消息中包含这些词时直接给原消息 +1（不经过 AI）')
        .default(['搬屎', '倒垃圾', '倒屎', '搬💩'])
})

const BANSHI_PROMPT = `你是一个群聊内容审核助手。请判断以下消息是否属于"搬屎"行为。

"搬屎"（也称"倒垃圾"）是指：将其他平台、论坛上的负面、猎奇、引战或令人不适的低质量内容，转发或分享到群聊中。典型特征：
- 截图转发其他群/平台的撕逼、吵架内容
- 分享猎奇、恶心、令人不适的图片或链接
- 搬运微博/贴吧/小红书等的引战帖、争议话题
- 转发造谣、极端言论等内容
- 分享低质量、毫无营养的垃圾信息

注意：正常的聊天、讨论、分享有用信息、玩梗等不属于搬屎。

请判断以下消息，只回复 JSON：{"isBanshi": true/false, "reason": "简短理由(10字以内)"}`

// Cooldown tracker: userId -> last check timestamp
const cooldowns = new Map()

function apply(ctx, config) {
    ctx.database.extend('banshi_records', {
        id: { type: 'char', length: 200 },
        platform: { type: 'char', length: 30 },
        guildId: { type: 'char', length: 100 },
        userId: { type: 'char', length: 100 },
        username: { type: 'char', length: 254 },
        count: 'unsigned',
        lastBanshiAt: { type: 'timestamp', nullable: true }
    }, { primary: 'id' })

    async function callAI(messageText) {
        const endpoint = (config.openaiEndpoint || '').replace(/\/$/, '')
        const url = `${endpoint}/chat/completions`

        const response = await ctx.http.post(url, {
            model: config.openaiModel,
            messages: [
                { role: 'system', content: BANSHI_PROMPT },
                { role: 'user', content: messageText }
            ],
            temperature: config.temperature ?? 0.3
        }, {
            timeout: 30000,
            headers: {
                'Authorization': `Bearer ${config.openaiApiKey}`,
                'Content-Type': 'application/json'
            }
        })

        const raw = response?.choices?.[0]?.message?.content || ''
        try {
            const parsed = JSON.parse(raw)
            return parsed
        } catch {
            // Try to find JSON in the response
            const match = raw.match(/\{[\s\S]*\}/)
            if (match) {
                return JSON.parse(match[0])
            }
            return { isBanshi: false, reason: '解析失败' }
        }
    }

    async function recordBanshi(session, targetId, targetName) {
        const guildId = session.guildId || session.channelId || 'direct'
        const recordId = `${session.platform}:${guildId}:${targetId}`

        try {
            const rows = await ctx.database
                .select('banshi_records')
                .where({ id: recordId })
                .execute()

            await ctx.database.upsert('banshi_records', [{
                id: recordId,
                platform: session.platform,
                guildId,
                userId: targetId,
                username: targetName,
                count: (rows[0]?.count || 0) + 1,
                lastBanshiAt: new Date()
            }])
        } catch (err) {
            ctx.logger.warn('搬屎记录失败:', err)
        }
    }

    // Message listener for auto detection
    ctx.on('message', async (session) => {
        if (!config.autoDetect) return
        if (!session.content || !session.userId) return
        if (!config.openaiApiKey) return

        const content = session.content.trim()

        // Skip short messages
        if (content.length < config.minMessageLength) return

        // Cooldown check
        const interval = config.checkInterval * 1000
        const lastCheck = cooldowns.get(session.userId)
        if (lastCheck && Date.now() - lastCheck < interval) return
        cooldowns.set(session.userId, Date.now())

        // Also handle manual trigger words via reply
        if (session.quote) {
            const triggered = config.triggerWords.some(w => content.includes(w))
            if (triggered) {
                const target = session.quote.user
                if (target?.id) {
                    await recordBanshi(session, target.id, target.name || target.nick || target.id)
                    return
                }
            }
        }

        // Skip bot messages
        if (ctx.bots.some(b => b.selfId === session.userId)) return

        try {
            const result = await callAI(content)
            if (result.isBanshi === true) {
                await recordBanshi(session, session.userId, session.username || session.userId)
                ctx.logger.info(`AI 检测搬屎: ${session.username} - ${result.reason}`)
            }
        } catch (err) {
            ctx.logger.warn('AI 搬屎检测失败:', err.message)
        }
    })

    // Leaderboard
    ctx.command('搬屎排行', '查看本群搬屎排行榜')
        .alias('搬屎大王')
        .alias('banshi')
        .action(async ({ session }) => {
            const guildId = session.guildId || session.channelId || 'direct'
            try {
                const records = await ctx.database
                    .select('banshi_records')
                    .where({ guildId, platform: session.platform })
                    .execute()

                if (!records?.length) return '🎉 本群暂无搬屎记录，群友都很文明！'

                const sorted = records.sort((a, b) => b.count - a.count).slice(0, config.leaderboardLimit)
                const medals = ['🥇', '🥈', '🥉']
                const lines = ['🏆 搬屎大王排行榜 🏆', '']
                sorted.forEach((r, i) => {
                    const medal = medals[i] || `${i + 1}.`
                    const time = r.lastBanshiAt ? new Date(r.lastBanshiAt).toLocaleDateString('zh-CN') : '未知'
                    lines.push(`${medal} ${r.username} — ${r.count} 次 (最近: ${time})`)
                })
                return lines.join('\n')
            } catch (err) {
                return '查询失败，请稍后再试。'
            }
        })

    // Self query
    ctx.command('我的搬屎', '查看自己的搬屎次数')
        .action(async ({ session }) => {
            const guildId = session.guildId || session.channelId || 'direct'
            const recordId = `${session.platform}:${guildId}:${session.userId}`
            try {
                const rows = await ctx.database
                    .select('banshi_records')
                    .where({ id: recordId })
                    .execute()
                if (!rows?.length) return '🎉 你没有搬屎记录，继续保持！'
                const r = rows[0]
                const time = r.lastBanshiAt ? new Date(r.lastBanshiAt).toLocaleDateString('zh-CN') : '未知'
                return `💩 ${r.username}，你在本群共被指认搬屎 ${r.count} 次 (最近: ${time})`
            } catch {
                return '查询失败，请稍后再试。'
            }
        })
}

module.exports = { Config, apply }
