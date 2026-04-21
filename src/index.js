const express = require('express');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
require('dotenv').config();

const prisma = require('./prisma');
const upload = require('./middleware/upload');
const parseJsonField = require('./utils/parseJsonField');
const { triggerN8nWorkflow } = require('./services/n8nService');

const app = express();
app.use(express.json());

function validateCallbackSecret(req, res, next) {
  const secret = req.headers['x-callback-secret'] || req.body.callbackSecret;
  if (!secret || secret !== process.env.CALLBACK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized callback' });
  }
  next();
}

app.get('/health', (_, res) => {
  res.json({ ok: true });
});

// 创建或更新用户配置
app.post('/api/profiles', upload.single('resume'), async (req, res) => {
  try {
    const email = req.body.email;
    if (!email) {
      return res.status(400).json({ error: 'email is required' });
    }

    const keywords = parseJsonField(req.body.keywords, []);
    const preferLanguages = parseJsonField(req.body.preferLanguages, []);
    const seniority = req.body.seniorityPreference || null;
    const location = req.body.location || null;

    const data = {
      email,
      location,
      keywords,
      preferLanguages,
      seniority,
    };

    if (req.file) {
      data.resumeUrl = req.file.path;
      data.resumeFilename = req.file.originalname;
      data.resumeMimeType = req.file.mimetype;
    }

    const existing = await prisma.userProfile.findUnique({ where: { email } });

    const profile = existing
      ? await prisma.userProfile.update({
          where: { email },
          data,
        })
      : await prisma.userProfile.create({
          data,
        });

    res.status(200).json({
      id: profile.id,
      email: profile.email,
      location: profile.location,
      keywords: profile.keywords,
      preferLanguages: profile.preferLanguages,
      seniority: profile.seniority,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to save profile' });
  }
});

// 创建一次运行任务
app.post('/api/runs', async (req, res) => {
  try {
    const { profileId } = req.body;
    if (!profileId) {
      return res.status(400).json({ error: 'profileId is required' });
    }

    const profile = await prisma.userProfile.findUnique({
      where: { id: profileId },
    });

    if (!profile) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    if (!profile.resumeUrl || !fs.existsSync(profile.resumeUrl)) {
      return res.status(400).json({ error: 'Resume file not found on server' });
    }

    const inputJson = {
      location: profile.location,
      keywords: profile.keywords,
      preferLanguages: profile.preferLanguages,
      seniority: profile.seniority,
      resumeFilename: profile.resumeFilename,
    };

    const run = await prisma.run.create({
      data: {
        status: 'PROCESSING',
        stage: 'QUEUED',
        profileId: profile.id,
        inputJson,
      },
    });

    triggerN8nWorkflow({
      runId: run.id,
      filePath: profile.resumeUrl,
      fileOriginalName: profile.resumeFilename || path.basename(profile.resumeUrl),
      profile,
      inputJson,
    }).catch(async (err) => {
      console.error('Failed to trigger n8n:', err.message);
      await prisma.run.update({
        where: { id: run.id },
        data: {
          status: 'FAILED',
          stage: 'TRIGGER_N8N',
          errorCode: 'N8N_TRIGGER_FAILED',
          errorMessage: err.message,
          finishedAt: new Date(),
          lastHeartbeatAt: new Date(),
        },
      });
    });

    res.status(202).json({
      runId: run.id,
      status: run.status,
      message: 'Run created and workflow triggered',
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to create run' });
  }
});

// 查询某次任务
app.get('/api/runs/:id', async (req, res) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: {
        profile: {
          select: {
            id: true,
            email: true,
            location: true,
            keywords: true,
            preferLanguages: true,
            seniority: true,
          },
        },
      },
    });

    if (!run) {
      return res.status(404).json({ error: 'Run not found' });
    }

    res.json(run);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to fetch run' });
  }
});

// n8n 心跳/成功/失败统一回调
app.post('/api/runs/:id/update', validateCallbackSecret, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, stage, errorCode, errorMessage, resultJson } = req.body;

    const updateData = {
      lastHeartbeatAt: new Date(),
    };

    if (status) updateData.status = status;
    if (stage) updateData.stage = stage;
    if (errorCode) updateData.errorCode = errorCode;
    if (errorMessage) updateData.errorMessage = errorMessage;
    if (resultJson !== undefined) updateData.resultJson = resultJson;

    if (status === 'COMPLETED' || status === 'FAILED' || status === 'TIMEOUT') {
      updateData.finishedAt = new Date();
    }

    await prisma.run.update({
      where: { id },
      data: updateData,
    });

    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Callback update failed' });
  }
});

// watchdog：每2分钟扫一次僵尸任务
cron.schedule('*/2 * * * *', async () => {
  try {
    const timeoutThreshold = new Date(Date.now() - 5 * 60 * 1000);

    const result = await prisma.run.updateMany({
      where: {
        status: 'PROCESSING',
        lastHeartbeatAt: {
          lt: timeoutThreshold,
        },
      },
      data: {
        status: 'TIMEOUT',
        stage: 'WATCHDOG',
        errorCode: 'WORKFLOW_STALLED',
        errorMessage: 'No heartbeat received for over 5 minutes',
        finishedAt: new Date(),
      },
    });

    if (result.count > 0) {
      console.log(`[Watchdog] Marked ${result.count} run(s) as TIMEOUT`);
    }
  } catch (error) {
    console.error('[Watchdog] Failed:', error.message);
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Backend listening on port ${port}`);
});