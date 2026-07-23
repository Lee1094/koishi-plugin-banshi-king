const { Schema } = require('koishi')

const Config = Schema.object({
    triggerWords: Schema.array(String)
        .role('table')
        .description('手动标记触发词：回复消息中包含这些词即给原消息发送者 +1')
        .default(['搬屎', '倒垃圾', '倒屎', '搬💩']),
    leaderboardLimit: Schema.number()
        .description('排行榜显示人数').min(1).max(50).default(10),
    selfCountDisallowed: Schema.boolean()
        .description('禁止自己给自己加次数').default(true),
    botDisallowed: Schema.boolean()
        .description('禁止给机器人加次数').default(true),
    // -- AI 自动检测（默认关闭）--
    aiDetect: Schema.boolean()
        .description('启用 AI 自动检测搬屎内容（建议先用手动标记，确认需求再开）')
        .default(false),
    openaiEndpoint: Schema.string()
        .description('AI: OpenAI 兼容 API 地址')
        .default('https://api.openai.com/v1'),
    openaiApiKey: Schema.string()
        .role('secret').description('AI: API Key'),
    openaiModel: Schema.string()
        .description('AI: 模型（建议用小模型如 gpt-4o-mini）')
        .default('gpt-4o-mini'),
    aiCheckCooldown: Schema.number()
        .description('AI: 全群检测冷却秒数（防止刷爆，建议 300 以上）')
        .min(60).max(3600).default(300)
})

const AI_PROMPT = `判断以下群聊消息是否属于"搬屎"行为。
"搬屎"（倒垃圾）指：转发其他平台/群的撕逼截图、引战内容、猎奇恶心信息、造谣等低质量内容。
普通聊天、玩梗、正常讨论、分享有用信息都不算搬屎。
只回复 true 或 false。`

let aiCooldownUntil = 0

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

    async function addOne(session, targetId, targetName) {
        const guildId = session.guildId || session.channelId || 'direct'
        const id = `${session.platform}:${guildId}:${targetId}`
        const rows = await ctx.database.select('banshi_records').where({ id }).execute()
        await ctx.database.upsert('banshi_records', [{
            id, platform: session.platform, guildId,
            userId: targetId, username: targetName,
            count: (rows[0]?.count || 0) + 1,
            lastBanshiAt: new Date()
        }])
    }

    // === 手动标记（主力） ===
    ctx.on('message', async (session) => {
        if (!session.quote) return
        if (!session.content) return

        const text = session.content.trim()
        const hit = config.triggerWords.some(w => text.includes(w))
        if (!hit) return

        const target = session.quote.user
        if (!target?.id) return

        if (config.selfCountDisallowed && target.id === session.userId) return
        if (config.botDisallowed && ctx.bots.some(b => b.selfId === target.id)) return

        await addOne(session, target.id, target.name || target.nick || target.id)
        ctx.logger.info(`搬屎: ${target.name} +1 (由 ${session.username} 标记)`)
    })

    // === AI 自动检测（可选，默认关闭） ===
    if (config.aiDetect && config.openaiApiKey) {
        // 消息特征：带链接 或 有转发标记 或 超过80字 才怀疑是搬屎
        const suspiciousRe = /https?:\/\/|\[聊天记录\]|\[转发\]|\[图片\]|\[视频\]|\[文件\]/

        ctx.on('message', async (session) => {
            if (!session.content || !session.userId) return
            if (ctx.bots.some(b => b.selfId === session.userId)) return

            const text = session.content.trim()
            // 特征过滤：不匹配的直接跳过
            if (!suspiciousRe.test(text) && text.length < 80) return

            // 全群冷却
            const now = Date.now()
            if (now < aiCooldownUntil) return
            aiCooldownUntil = now + config.aiCheckCooldown * 1000

            const isBanshi = await checkAI(text)
            if (isBanshi) {
                await addOne(session, session.userId, session.username || session.userId)
                ctx.logger.info(`AI 检测搬屎: ${session.username}`)
            }
        })
    }

    async function checkAI(text) {
        try {
            const ep = (config.openaiEndpoint || '').replace(/\/$/, '')
            const res = await ctx.http.post(`${ep}/chat/completions`, {
                model: config.openaiModel,
                messages: [
                    { role: 'system', content: AI_PROMPT },
                    { role: 'user', content: text.slice(0, 500) }
                ],
                temperature: 0,
                max_tokens: 5
            }, {
                timeout: 15000,
                headers: {
                    'Authorization': `Bearer ${config.openaiApiKey}`,
                    'Content-Type': 'application/json'
                }
            })
            const answer = res?.choices?.[0]?.message?.content || ''
            return answer.toLowerCase().includes('true')
        } catch (err) {
            ctx.logger.warn('AI 搬屎检测异常:', err.message)
            return false
        }
    }

    // === 排行榜 ===
    ctx.command('搬屎排行', '查看本群搬屎排行榜')
        .alias('搬屎大王').alias('banshi')
        .action(async ({ session }) => {
            const guildId = session.guildId || session.channelId || 'direct'
            const records = await ctx.database
                .select('banshi_records')
                .where({ guildId, platform: session.platform })
                .execute()
            if (!records?.length) return '🎉 本群暂无搬屎记录！'

            const sorted = records.sort((a, b) => b.count - a.count).slice(0, config.leaderboardLimit)
            const m = ['🥇', '🥈', '🥉']
            return ['🏆 搬屎大王排行榜 🏆', '', ...sorted.map((r, i) => {
                const t = r.lastBanshiAt ? new Date(r.lastBanshiAt).toLocaleDateString('zh-CN') : '未知'
                return `${m[i] || (i + 1 + '.')} ${r.username} — ${r.count} 次 (最近: ${t})`
            })].join('\n')
        })

    // === 我的搬屎 ===
    ctx.command('我的搬屎', '查看自己的搬屎次数')
        .action(async ({ session }) => {
            const guildId = session.guildId || session.channelId || 'direct'
            const id = `${session.platform}:${guildId}:${session.userId}`
            const rows = await ctx.database.select('banshi_records').where({ id }).execute()
            if (!rows?.length) return '🎉 你没有搬屎记录！'
            const r = rows[0]
            const t = r.lastBanshiAt ? new Date(r.lastBanshiAt).toLocaleDateString('zh-CN') : '未知'
            return `💩 ${r.username}，本群共被标记搬屎 ${r.count} 次 (最近: ${t})`
        })
}

module.exports = { Config, apply }
