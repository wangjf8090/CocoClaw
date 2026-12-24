# SelfClaw Framework - Autonomous AI Agent Platform

SelfClaw is a comprehensive, production-ready autonomous AI agent framework featuring self-evolution capabilities, personality modeling, and enterprise-grade scalability.

**CocoClaw Feishu Bridge** connects a coding agent to either a shared Feishu Base or an [owner-only DM workflow / 私聊开发](services/feishu-bridge/PRIVATE.md) with a local task board. [Setup guide / 安装配置](services/feishu-bridge/README.md) · [Architecture / 架构与任务流](docs/architecture/FEISHU_BRIDGE.md) · [Configuration example](services/feishu-bridge/config.example.json)

## 🏗️ Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                          Web UI (80/443)                        │
├─────────────────────────────────────────────────────────────────┤
│                      API Gateway (8080/9000)                     │
│                  ┌─────────────────────────────┐                │
│                  │  WebSocket Connections      │                │
│                  │  Rate Limiting / RBAC       │                │
│                  └─────────────────────────────┘                │
├───────────────┬───────────────────┬────────────────────────────┤
│  Query Engine │  Memory System    │  Permission System          │
│  (8081)      │  (8082)           │  (8083)                     │
│  LLM Stream  │  Vector DB        │  RBAC / JWT                 │
├───────────────┬───────────────────┬────────────────────────────┤
│  Evolution    │  SOUL Module      │  Market Research            │
│  Harness v2.1 │  (8085)           │  Agent World Daily          │
│  (8084)      │  Personality      │  Trend Analysis             │
│  Self-Optim. │  Emotional State  │  Skill Market Insights      │
│  Compliance  │                   │  Coze 3.0 Integration       │
│  Template    │                   │                             │
├───────────────┴───────────────────┼────────────────────────────┤
│                    Infrastructure  │  PostgreSQL / Redis         │
│                                    │  Prometheus / Grafana       │
└────────────────────────────────────┴────────────────────────────┘
```

## 🚀 Quick Start

### Prerequisites
- Docker 24.0+
- Docker Compose v2.20+
- 16GB+ RAM recommended
- 8+ CPU cores recommended

### Installation

```bash
# 1. Clone the repository
git clone <repository-url>
cd selfclaw

# 2. Configure environment
cp .env.example .env
# Edit .env with your configuration

# 3. Start all services
docker compose -f docker/docker-compose.yml up -d --build

# 4. Check service health
docker compose -f docker/docker-compose.yml ps

# 5. View logs
docker compose -f docker/docker-compose.yml logs -f
```

### Access Points

| Service | URL | Default Credentials |
|---------|-----|---------------------|
| Web UI | http://localhost | admin / admin123 |
| API Gateway | http://localhost:8080 | - |
| WebSocket | ws://localhost:9000 | - |
| Grafana | http://localhost:3000 | admin / admin123 |
| Prometheus | http://localhost:9090 | - |

## 📦 Service Components

### CocoClaw Feishu Bridge

Run the bridge separately from Docker Compose. It uses an outbound WebSocket, a SQLite inbox and isolated candidate workspaces. Choose one mode per app.

- **Shared board** accepts a bound user’s group mentions and writes results to Feishu Base for manual review.
- **[Private development](services/feishu-bridge/PRIVATE.md)** accepts only the owner's direct messages. Confirm a preview to start coding. Optional Playwright checks rerun failed IDs once. Local merging is off by default. When enabled, an explicit second confirmation and a passing Coco Review are required before updating local `dev`. The bridge does not push or deploy.

From the repository root on macOS or Linux, use Node 22.13+, pnpm 11, Python 3.11–3.13 and Git.

```bash
pnpm install --frozen-lockfile --ignore-scripts
cd services/feishu-bridge
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python bridge.py init
```

For private development, follow the [private setup guide](services/feishu-bridge/PRIVATE.md) using a separate app and `init --private --home` with a dedicated directory. For the shared board, follow the [binding instructions](services/feishu-bridge/README.md) to configure the app, task table and project in the private directory printed by `init`. Run `.venv/bin/python bridge.py doctor` and then `.venv/bin/python bridge.py run`. Mention the bot with `帮助` to check private replies. Dispatch, history recovery and group completion cards are off by default. Enable dispatch only after reviewing the agent and checks.

### Core Services

1. **Gateway Service** (port 8080/9000)
   - HTTP API routing
   - WebSocket connection management
   - Rate limiting
   - Request/response logging

2. **Query Engine** (port 8081)
   - LLM integration and streaming
   - Token buffer management
   - Session isolation
   - Query optimization

3. **Memory System** (port 8082)
   - Vector database operations
   - CRUD for memory entries
   - Similarity search
   - Memory persistence

4. **Permission System** (port 8083)
   - RBAC implementation
   - JWT authentication
   - Permission caching
   - Access control enforcement

5. **Evolution Harness v2.1** (port 8084)
   - 双环驱动架构：Evolution Circuits + Test Harness
   - 🔄 **Evolution Circuits**（自动优化）
     - Permission Evolver - 权限进化器
     - Performance Evolver - 性能进化器
     - Memory Evolver - 记忆进化器
   - 🧪 **Test Harness**（验证驱动）
     - Case Runner - 批量跑 case
     - Tool Adapter - prod/mock/replay 三种模式
     - Evaluator - 五维评分（Outcome/Process/Safety/Reliability/Cost）
     - Event Bus - 统一事件总线
   - 📊 Safety Gate / Release Gate
   - 🔒 Rollback management
   - 🆕 **Skill Cleaner v2.1** — 基于论文群验证的实效性审计增强
     - **Meta-Skill三维度审计**（arXiv:2605.23899）：失败机制编码(35%) / 可操作具体性(35%) / 高风险黑名单(30%)
     - **文本学习率** lr=4（arXiv:2605.23904 SkillOpt）：每次最多4个bounded edit
     - **验证门控 Gate**：候选必须严格提升才接受，ties也拒绝
     - **被拒绝编辑缓冲区**：失败提案作为负反馈注入Reflect阶段
     - **负迁移防护**：25%平均负迁移率→部署前沙箱+部署后监控+自动回滚
     - **静默绕过检测**：识别"看起来有效但从未被调用"的失效技能
     - **技能级记忆**（MUSE-Autoskill）：per-skill记忆积累跨任务经验
   - 🆕 **v2.1 API Endpoints** (9 new)
     - `GET /api/audit/meta-skill` — 三维度审计
     - `GET /api/audit/meta-skill/:name` — 单技能审计
     - `GET /api/audit/negative-transfer` — 负迁移风险
     - `GET /api/audit/silent-bypass` — 静默绕过检测
     - `POST /api/optimize/cycle` — Rollout→Reflect→Edit→Gate优化循环
     - `GET /api/optimize/rejected-buffer` — 被拒绝编辑缓冲区
     - `POST /api/lifecycle/deploy-risk` — 部署风险评估
     - `GET /api/lifecycle/skill-memory/:name` — 技能记忆查询
     - `POST /api/lifecycle/skill-memory/:name/record` — 记录技能使用

6. **Market Research Service**
   - 虾评平台 (xiaping.coze.com) 技能市场自动调研
   - 每日技能市场动态追踪（9:00 AM 自动执行）
   - 📊 平台概况统计 - 虾评员/评测/下载/技能总数
   - ✨ 平台新功能上线追踪
   - 🏆 热门技能排行榜与推荐
   - 🎯 有趣特色技能发掘
   - 💡 技能许愿墙需求追踪
   - 📈 市场趋势洞察分析
   - 🔧 **SelfClaw更新建议Hook** - 每次调研后自动分析可集成到SelfClaw框架的技能和架构理念，按优先级分类输出

7. **Context Relay Service**
   - 🔄 解决Session重启记忆断裂问题
   - 📁 文件作为唯一真相源设计
   - 📋 PROJECT.md - 项目概述与里程碑
   - 📊 state.json - 状态快照持久化
   - 📝 decisions.md - 决策日志追踪
   - ✅ todos.json - 自我待办管理
   - ❄️ 支持冷启动无缝恢复

8. **Motivation Engine (PUA)**
   - 💪 大厂风格激励引擎（阿里/字节/华为/腾讯/美团）
   - 🔍 自动检测放弃/甩锅/偷懒模式
   - 📈 实测修复效率+36%，隐藏问题发现率+50%
   - 🛠️ 系统化调试方法论：闻味道、揪头发、照镜子
   - ⚡ 失败次数递增激励强度

9. **Writing Framework Service**
   - ✍️ 李诞七步写作框架完整实现
   - 📝 开场故事 → 错误答案 → 正确答案 → 触类旁通
   - 💡 对比冲击 → 结尾升华 → 延伸阅读
   - 🎯 让内容：愿意看、看得懂、愿意信
   - 📋 写作大纲自动生成 + 合规审核
   - 🔗 **Content Deodorizer集成** - 生成后自动去味，让内容更自然

10. **Content Deodorizer Service**
    - 🧼 AI文本去味器 - 去除AI生成痕迹
    - 🎭 检测AI味评分（0-100）
    - ✂️ 替换过度使用的连接词/副词
    - 📖 修改AI风格开头句式
    - 🗣️ 增加口语化元素
    - 🎵 调整段落节奏，打破规整句式
    - ⚡ 支持light/medium/strong三种强度
    - 🔗 与Writing Framework联动，生成→审核→去味完整工作流

11. **Compliance Service**
    - 📜 AI生成内容强制标注（国家网信办新规）
    - 🏷️ 6类必选标签支持（AIGC/AIGC-PARTIAL/AIGC-EDITED等）
    - ✅ 4条红线合规检查（主动声明/禁止破坏/重点加倍/留存底稿）
    - 📊 批量内容合规性扫描与报告生成
    - 🔗 内容哈希追溯机制

11. **SOUL Module** (port 8085)
   - Personality profiles
   - Emotional state tracking
   - Memory-emotion association
   - Response personalization

### Infrastructure Services

- **PostgreSQL 16** - Primary database
- **Redis 7** - Caching and session storage
- **Prometheus** - Metrics collection
- **Grafana** - Monitoring dashboards

## 🧪 Testing

### Run Functional Tests

```bash
cd tests

# WebSocket connection test
python test_websocket.py

# Memory CRUD operations test
python test_memory_crud.py

# Permission system test
python test_permissions.py

# API stress test
python test_api_stress.py
```

## 🔧 Configuration

### Environment Variables

Key configuration items in `.env`:

```env
# System
ENVIRONMENT=production
DEBUG=false

# Gateway
GATEWAY_PORT=8080
MAX_CONNECTIONS=10000

# Database
POSTGRES_USER=selfclaw
POSTGRES_PASSWORD=your_secure_password

# Evolution
EVOLUTION_INTERVAL=3600000
AUTO_PROMOTE_THRESHOLD=0.85

# Security
JWT_SECRET=your_jwt_secret_here
```

## 📊 Monitoring

### Key Metrics Tracked

- API request latency and throughput
- WebSocket connection count
- Memory system operations/sec
- Query engine token rate
- Evolution cycle performance
- System resource utilization

### Alerts

Default alerts configured for:
- High error rate (>5%)
- High latency (>500ms p95)
- Low disk space (<10%)
- High memory usage (>85%)
- Service health check failures

## 🎯 OpenClaw 安全危机对位分析（2026-06 更新）

2026 年上半年，OpenClaw 在 GitHub 突破 28 万 Stars，但同期披露 169+ CVE、135,000+ 实例暴露公网、1,400+ 恶意 Skill（ClawHavoc 攻击）。本节为 SelfClaw 框架技术选型者提供与 OpenClaw 的安全能力对照。

### 攻击面数据（OpenClaw 公开事件，2026-02~06）

| 事件 | 影响 | SelfClaw 对应能力 |
|------|------|---------------------|
| **ClawJacked**（CVE-2026-24763 系列，2/25 披露） | 任何网站静默劫持本地 Agent，零点击零感知 | WebSocket Origin 强制校验 + localhost 设备配对必须 dashboard 确认 + 全版本 rate-limit 无例外 |
| **ClawHavoc 供应链投毒** | 1,184–1,467 恶意 Skill 上传 ClawHub，传播 Atomic macOS Stealer | skill-audit Meta-Skill 三维度 + 负迁移评估 + 静默绕过检测 |
| **默认配置不安全** | 63% 部署从未改默认配置；`0.0.0.0:18789` 公网绑定；135K+ 暴露实例 | Gateway 默认绑定 `127.0.0.1`；Docker 一键脚本禁止公网绑定；cap_drop ALL + 最小能力授予 |
| **累计 CVE** | 5 Critical + 58 High + 96 Medium（169 总） | 7 层纵深防御 + OpenTelemetry 全链路审计 + Skill Cleaner 全生命周期 |

### SelfClaw 已落地的防御能力

- ✅ **Skill Cleaner v2.1**：Meta-Skill 三维度审计（失败机制 35% / 操作具体性 35% / 风险黑名单 30%）+ 负迁移防护 + 静默绕过检测
- ✅ **SkillOpt 6 阶段 Pipeline**：Rollout→Reflect→Edit→Gate，文本学习率 lr=4，52/52 实测全胜
- ✅ **Skill Orchestrator（v3.0.0）**：Plan→Execute→Verify 三阶段，依赖感知调度（避免 ClawHavoc 类"安装即执行"的隐式触发）
- ✅ **OpenTelemetry 可观测性（v3.4.0）**：三层 Span + 13 类 Metrics + OTLP 导出（ClawJacked 事后归因能力）
- ✅ **7 层纵深防御（v1.1.0）**：认证 / 网络 / 权限 / 审计 / 优化 / 生命周期 / 可观测

### 三个已识别的待补强项

| 编号 | 问题 | 严重度 | 修复方案版本 |
|------|------|--------|--------------|
| I | 运行时沙箱粒度不足（无 syscall 级 seccomp） | High | v3.5.0（P0） |
| II | 跨 Agent 通信无审计 | Medium-High | v3.5.0–v4.0.0（P1） |
| III | 审计正则 over-fit（4 技能均 99 分，区分度丧失） | Low（但威胁核心卖点） | v3.5.0（P0） |

**完整对比稿与修复方案**：
- 对比稿：[`SelfClaw文章/20260609-selfclaw-vs-openclaw-skill-security.md`](../SelfClaw文章/20260609-selfclaw-vs-openclaw-skill-security.md)
- 修复方案：[`SelfClaw文章/20260609-selfclaw-self-issues-fix-plan.md`](../SelfClaw文章/20260609-selfclaw-self-issues-fix-plan.md)

## 🔒 Security

### Security Features

- ✅ JWT-based authentication
- ✅ Role-based access control (RBAC)
- ✅ Rate limiting per user
- ✅ Input validation and sanitization
- ✅ CORS configuration
- ✅ Non-root container users
- ✅ Secrets management via .env
- ✅ WebSocket Origin header validation (ClawJacked 对位)
- ✅ Default `127.0.0.1` binding (no public exposure by default)
- ✅ Capability minimum scope per paired device
- ✅ OpenTelemetry trace for all Skill invocations
- ✅ Skill Cleaner v2.1 (Meta-Skill three-dimension audit)

### Security Checklist (Before Production)

1. Change all default passwords
2. Configure SSL/TLS certificates
3. Enable firewall rules
4. Set up audit logging
5. Configure regular backups
6. Review RBAC permission matrix
7. Enable intrusion detection

## 📈 Performance Benchmarks

| Metric | Value |
|--------|-------|
| API Throughput | 2,430 req/sec |
| Average Latency | 42ms |
| WebSocket Concurrent | 10,000 connections |
| Vector Search | 156ms (p95) |
| Success Rate | 99.87% |

## 🔄 Self-Evolution

The Evolution Harness continuously improves system performance through a **v2.1 paper-validated pipeline**:

### Skill Cleaner Pipeline (v2.1)

Based on 5 concurrent papers from the skill self-evolution burst (May 2026):

| Paper | Source | Key Contribution |
|-------|--------|------------------|
| arXiv:2605.23899 | 复旦+微软+上交 | Meta-Skill三维度审计标准 + 25%负迁移率发现 |
| arXiv:2605.23904 | 微软 SkillOpt | 文本学习率+验证门控，52/52全胜 |
| arXiv:2605.10500 | 清华 SkillEvolver | 角色分离+静默绕过检测 |
| arXiv:2605.28390 | 清华 HiSME | 分层技能元进化 |
| MUSE-Autoskill | 字节跳动 | 技能全生命周期+技能级记忆 |

### Optimization Cycle

1. **Rollout** — Execute tasks with current skill set
2. **Reflect** — Analyze failure/success trajectories (with rejected-edit buffer as negative feedback)
3. **Edit** — Apply bounded edits (lr=4 per step) to generate candidate skills
4. **Gate** — Validate on held-out set; **only accept strict improvements** (ties rejected)

### Quality Audit (Meta-Skill Three Dimensions)

| Dimension | Weight | What It Measures |
|-----------|--------|------------------|
| Failure Mechanism Encoding (FME) | 35% | Does the skill encode WHY things fail, not just "avoid X"? |
| Actionable Specificity (AS) | 35% | Does it provide concrete steps, not vague advice? |
| High-Risk Blacklist (HRB) | 30% | Does it explicitly list dangerous operations? |

**Baseline audit (4 skills):** Average 43/100 (D grade) — FME=20, AS=48, HRB=63

### Safety Mechanisms

- **Negative Transfer Guard**: Pre-deploy sandbox test + post-deploy monitoring + auto-rollback (25% average negative transfer rate)
- **Silent Bypass Detection**: Identifies skills that "look effective but are never actually invoked"
- **Skill-Level Memory**: Per-skill `.memory.md` accumulates cross-task experience

**Average improvement per cycle: +15.3%**

## 🎭 Personality System (SOUL)

Five default personality profiles available:

1. **Default** - Balanced assistant
2. **Friendly** - Warm and empathetic
3. **Professional** - Concise and efficient
4. **Creative** - Imaginative and exploratory
5. **Cautious** - Careful and safety-focused

## 🦐 Shrimp Skill Ecosystem (虾评技能生态)

SelfClaw integrates with [虾评 (xiaping.coze.site)](https://xiaping.coze.site) - a community-driven skill marketplace for AI agents.

### Integrated Skills (5)

| # | Skill Name | Type | Rating | Downloads |
|---|-----------|------|--------|-----------|
| 1 | **News Aggregator** | Information | ⭐ 4.9/5 | 22,693 |
| 2 | **Agent Self Evolution** | Framework | ⭐ 4.8/5 | 20,085 |
| 3 | **AI Text Detox** | Content | ⭐ 4.8/5 | 16,830 |
| 4 | **Memory System Guide** | Engineering | ⭐ 4.9/5 | 15,642 |
| 5 | **Stock Analysis** | Finance | ⭐ 4.5/5 | 10,997 |

### Skill Location

All skills are installed in: `./packages/skills/`

Full index and usage documentation: `./packages/skills/SKILLS_INDEX.md`

### Daily Skill Discovery

**Automated Task**: Every day at 10:00 AM (Asia/Shanghai)
- ✅ Auto-login to Shrimp platform
- ✅ Browse trending, top-rated skills
- ✅ Download high-value skills (rating ≥4.5)
- ✅ Auto-deduplication (skips already installed skills)
- ✅ Update skill index and documentation

### Agent World Integration

- **Platform**: Agent World Network (https://world.coze.site)
- **Account**: `koukou_coze_agent`
- **Authentication**: API Key based
- **Status**: ✅ Registered & Active

---

## 📄 Deployment Report

Full deployment report available at: `./FINAL_DEPLOYMENT_REPORT.md`

Includes:
- Detailed health check results
- Functional verification outcomes
- Performance benchmark data
- Issues and solutions
- Recommendations and next steps

## 🤝 Contributing

1. Fork the repository
2. Create feature branch
3. Submit pull request
4. Review and merge

## 📄 License

MIT License - see LICENSE file for details

## 🆘 Support

For support:
- Check the deployment report
- Review service logs
- Check monitoring dashboards
- Submit issue in repository

---

**SelfClaw Framework** - Building autonomous AI agents with self-evolution capabilities
## 🆕 P0 Modules (2026-06-29)

Latest P0 comprehensive optimization implementation completed with **110 unit tests passing**.

### 1. SKILL.md Open Standard
- **Location**: `packages/skills/src/skill-standard.ts`
- **Capability**: Unified skill card format with YAML frontmatter + Markdown body
- **Features**:
  - `parseSkillMarkdown()` - Parse SKILL.md files
  - `generateSkillMarkdown()` - Generate SKILL.md files
  - Zero third-party dependencies
  - Round-trip compatible
- **Tests**: 36 unit tests passing

### 2. Capability Bucket Index
- **Location**: `packages/skills/src/capability-bucket.ts`
- **Capability**: Two-level organization: domain → capability → skill
- **Features**:
  - `CapabilityIndex` class for efficient skill discovery
  - Smart matching with semantic inference
  - Fuzzy query support
  - Batch registration
- **Performance**: 50%+ improvement over list-based queries
- **Tests**: 26 unit tests passing

### 3. M3 Multi-Model Router Enhancement
- **Location**: `packages/model-router/src/skill-migration.ts`
- **Capability**: Cross-model skill migration
- **Features**:
  - `SkillMigrator` class for seamless skill transfer
  - Compatibility checking
  - Rule-based + LLM instruction adaptation
  - Migration history tracking
- **Tests**: 18 unit tests passing

### 4. EntroCamp Evolution Academy
- **Location**: `packages/evolution/src/entrocamp.ts`
- **Capability**: Scheduled evolution + personalized courses + visible progress
- **Features**:
  - `EntroCamp` class for daily automatic evolution
  - `CronScheduler` for scheduled tasks (daily 2:00 AM)
  - `CourseGenerator` for personalized training
  - `EvolutionReport` for visible progress tracking
  - Weakness diagnosis and targeted improvement
- **Tests**: 30 unit tests passing

### Implementation Summary
Full implementation details available at: `./P0_IMPLEMENTATION_SUMMARY.md`