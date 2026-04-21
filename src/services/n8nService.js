const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');

async function triggerN8nWorkflow({ runId, filePath, fileOriginalName, profile, inputJson }) {
  const form = new FormData();

  form.append('runId', runId);
  form.append('profileId', profile.id);
  form.append('callbackSecret', process.env.CALLBACK_SECRET);
  form.append('config', JSON.stringify(inputJson));
  form.append('resume', fs.createReadStream(filePath), fileOriginalName);

  return axios.post(process.env.N8N_WEBHOOK_URL, form, {
    headers: form.getHeaders(),
    timeout: 30000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });
}

module.exports = {
  triggerN8nWorkflow,
};