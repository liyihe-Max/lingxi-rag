# 一键部署提示词（给你的 AI 智能体）

把下面整段提示词复制给你的 AI 编程智能体（Claude Code / Cursor / WorkBuddy / Copilot Agent 等），
它会在你的本机把灵犀 RAG 跑起来。你只需要在旁边回答它必要的确认问题。

---

## 提示词正文（复制以下全部内容）

```
你是我的部署工程师。请在我的本机把「灵犀 RAG」知识库问答系统完整跑起来，目标：
浏览器打开 http://127.0.0.1:5173 能登录、建库、上传文档、问答带引用、跑评测。

仓库：https://github.com/liyihe-Max/lingxi-rag （先 git clone 到本地工作目录）

按以下顺序执行，每步完成后验证再进入下一步；遇到需要我决策的（端口冲突、是否装 GPU 版依赖）先问我：

1. 环境检查：Docker、Python 3.9+、Node 18+、Ollama 是否已装；缺什么装什么（问我确认后装）。
   有 NVIDIA 显卡则记录显存大小（决定 rerank 走 GPU 还是 CPU）。

2. 启动 RAGFlow（解析/检索引擎）：
   docker run -d --name ragflow -p 18080:80 -v $PWD/ragflow-data:/ragflow/data infiniflow/ragflow:latest
   等健康后打开 http://127.0.0.1:18080 注册管理员账号，生成 API Key（ragflow- 开头），记录下来。

3. 本地模型：
   ollama pull bge-m3            # embedding，必需
   ollama pull qwen3:8b          # 内网回答模型，可选（不用内网模型可跳过，问答走云端）
   rerank 服务：仓库 backend/rerank_server_v3_gpu.py
     - 有 GPU 且显存>=8G：用 GPU fp16 主路（需 torch CUDA 环境），端口 8402
     - 无 GPU：自动降级 CPU int8（需 onnxruntime + 模型权重 bge-reranker-v2-m3）
     - 权重下载：HF/BAAI bge-reranker-v2-m3；int8 量化用 onnxruntime quantize_dynamic（仓库 README 有命令）
   在 RAGFlow「模型提供商」注册：Ollama(http://127.0.0.1:11434) 与 Xinference(http://127.0.0.1:8402)，
   并注册模型 bge-m3:latest(embedding)、bge-reranker-v2-m3(rerank)、qwen3:8b(chat,可选)。

4. 薄代理（后端）：
   cd backend && cp .env.example .env
   填 RAGFLOW_BASE=http://127.0.0.1:18080 与第2步的 RAGFLOW_API_KEY
   pip install fastapi uvicorn httpx python-dotenv python-multipart pdfplumber pymupdf openpyxl python-pptx python-docx beautifulsoup4 "markitdown[all]"
   python -m uvicorn app:app --host 0.0.0.0 --port 8400
   验证：curl http://127.0.0.1:8400/rag/health 返回 ok。

5. 前端：
   cd frontend && npm install && npm run dev
   验证：http://127.0.0.1:5173 出现登录页。

6. 导入自带示例知识库（可选但推荐，便于立刻体验）：
   编辑 deploy/cat_build.py 顶部路径指向你的 RAGFlow 与 data/datasets，运行 python deploy/cat_build.py。

7. 初始账号：代理默认管理员 admin / lingxi2026（首次登录后请立即在「用户管理」改密码）。

8. 端到端验收（必须全部通过才算完成）：
   a. 登录 → 知识库页能看到示例库；
   b. 上传一份 PDF/TXT → 解析成功出切片；
   c. 智能问答问一个文档里的事实 → 答案带 [ID:n] 引用角标，点开能看原文切片；
   d. 质量评测 → 新建跑分任务选内置考卷 → 跑完出正确率报告。
   任一失败：读代理日志与 RAGFlow 日志定位修复，不要跳过。

约束：
- 不要改仓库业务代码来"绕过"问题；配置问题改配置，依赖问题装依赖。
- 所有密钥只写进 backend/.env（已被 gitignore），不要提交、不要打印到聊天里。
- 完成后给我一份「启动清单」：各服务端口、启动命令、停止命令、日志位置。
```

---

## 给人看的补充说明

- **最低配置**：无 GPU 也能跑（rerank 走 CPU int8，单题约 20-40s）；有 8G+ 显存体验最佳（单题约 5s）。
- **云端模型可选**：不配云端 Key 时，问答用内网 Ollama 模型；出题/判分等评测功能需要云端模型（百炼/硅基流动），可在「模型设置」后补。
- **数据安全**：embedding / rerank / 内网回答全部本地推理，文档不出内网。
- 详细手动步骤见 [README 快速开始](../README.md#快速开始)；界面操作见 [使用指南](USAGE.md)。
