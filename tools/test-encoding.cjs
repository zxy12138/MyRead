'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeText } = require('../app/main/fs-service');

// 固定字节对应下列测试文本。无需本机语言包或第三方编码器。
const samples = {
  gbk: {
    text: '海风吹动纸帆，蓝色小船安静靠岸。',
    bytes: [
      186, 163, 183, 231, 180, 181, 182, 175, 214, 189, 183, 171, 163, 172, 192, 182,
      201, 171, 208, 161, 180, 172, 176, 178, 190, 178, 191, 191, 176, 182, 161, 163,
    ],
  },
  shift_jis: {
    text: '海から風が吹いた。青い船が静かに港へ着いた。',
    // 去掉两个句号后恰好 20 个汉字和假名，验证短文本判别的临界值。
    bytes: [
      138, 67, 130, 169, 130, 231, 149, 151, 130, 170, 144, 129, 130, 162, 130, 189,
      129, 66, 144, 194, 130, 162, 145, 68, 130, 170, 144, 195, 130, 169, 130, 201,
      141, 96, 130, 214, 146, 133, 130, 162, 130, 189, 129, 66,
    ],
  },
};

for (const [encoding, declared] of [
  ['gbk', 'utf-8'],
  ['shift_jis', 'utf-8'],
  ['shift_jis', 'shift_jis'],
  ['gbk', 'gbk'],
  ['shift_jis', null],
]) {
  const { text, bytes } = samples[encoding];
  const label = encoding + ' 声明 ' + (declared || '缺失');
  const meta = declared ? '<meta charset="' + declared + '">' : '';
  const html = Buffer.concat([Buffer.from(meta + '<p>'), Buffer.from(bytes), Buffer.from('</p>')]);
  const result = decodeText(html);
  test(label + ' 正文完整', () => assert.equal(result.text, meta + '<p>' + text + '</p>'));
  test(label + ' 无替换符、半角片假名或控制字符', () => {
    assert.doesNotMatch(result.text, /[\ufffd\uff61-\uff9f\u0080-\u009f]/);
  });
  test(label + ' 编码和声明识别正确', () => {
    assert.equal(result.encoding, encoding);
    assert.equal(result.declared, declared);
    assert.equal(result.overridden, declared !== null && declared !== encoding);
  });
}
