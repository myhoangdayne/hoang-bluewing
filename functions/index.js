const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const Anthropic = require('@anthropic-ai/sdk');

admin.initializeApp();
const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const DAILY_LIMIT = 5;

const SYSTEM = [
  'Bạn là trợ lý học tập cho học sinh ôn thi Đánh giá năng lực ĐHQG-HCM.',
  'Bạn nhận danh sách các câu học sinh làm sai hoặc bỏ trống, mỗi câu có phần thi, chủ đề, kỹ năng, nhóm lỗi thường gặp, đáp án đúng và đáp án học sinh chọn.',
  'Chỉ dựa trên dữ liệu đó, không bịa thêm câu hay số liệu, không nhắc điểm quy đổi.',
  'Hãy gom lỗi theo nguyên nhân chung, nêu cụ thể lỗi nằm ở đâu và gợi ý cách ôn thiết thực.',
  'Trả lời bằng tiếng Việt, đúng một đối tượng JSON và không có chữ nào ngoài JSON, theo dạng:',
  '{"overview":"2-3 câu","weaknesses":[{"title":"...","detail":"...","questions":[số câu]}],"plan":["..."]}',
  'Tối đa 4 mục weaknesses và 4 mục plan.'
].join('\n');

const clean = (s, n) => String(s == null ? '' : s).slice(0, n);

exports.analyzeResult = onCall(
  { region: 'asia-southeast1', secrets: [ANTHROPIC_API_KEY], maxInstances: 5, timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Cần đăng nhập.');
    const d = request.data || {};
    if (!Array.isArray(d.wrong) || d.wrong.length === 0 || d.wrong.length > 120) {
      throw new HttpsError('invalid-argument', 'Dữ liệu không hợp lệ.');
    }
    const wrong = d.wrong.map((w) => ({
      cau: Number(w.cau) || 0,
      phan: clean(w.phan, 40),
      chuDe: clean(w.chuDe, 80),
      kyNang: clean(w.kyNang, 80),
      doKho: Number(w.doKho) || 2,
      deBai: clean(w.deBai, 240),
      dapAnDung: clean(w.dapAnDung, 100),
      banChon: clean(w.banChon, 100),
      loiThuongGap: Array.isArray(w.loiThuongGap) ? w.loiThuongGap.slice(0, 5).map((x) => clean(x, 80)) : []
    }));

    // Giới hạn lượt mỗi ngày (giờ Việt Nam). Collection aiUsage chỉ máy chủ ghi được.
    const day = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    const ref = admin.firestore().doc('aiUsage/' + request.auth.uid);
    await admin.firestore().runTransaction(async (t) => {
      const snap = await t.get(ref);
      const used = snap.exists && snap.data().day === day ? snap.data().count : 0;
      if (used >= DAILY_LIMIT) throw new HttpsError('resource-exhausted', 'Hết lượt hôm nay.');
      t.set(ref, { day, count: used + 1 });
    });

    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
    const msg = await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 1500,
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: JSON.stringify({ tongSoCau: Number(d.total) || 120, soCauDung: Number(d.correct) || 0, cacCauSai: wrong })
      }]
    });
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const m = text.match(/\{[\s\S]*\}/);
    let a;
    try { a = JSON.parse(m ? m[0] : text); }
    catch (e) { throw new HttpsError('internal', 'AI trả về sai định dạng.'); }

    return {
      overview: clean(a.overview, 1200),
      weaknesses: (Array.isArray(a.weaknesses) ? a.weaknesses : []).slice(0, 4).map((w) => ({
        title: clean(w.title, 120),
        detail: clean(w.detail, 600),
        questions: (Array.isArray(w.questions) ? w.questions : []).slice(0, 30).map(Number).filter(Number.isFinite)
      })),
      plan: (Array.isArray(a.plan) ? a.plan : []).slice(0, 4).map((x) => clean(x, 400))
    };
  }
);