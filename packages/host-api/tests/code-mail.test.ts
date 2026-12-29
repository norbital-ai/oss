import { expect, it } from 'vitest';
import { code_mail } from '../src/code-mail.ts';

it('identifies the destination in every email representation and escapes its HTML', () => {
	const mail = code_mail('123456', 'Example <lab> & coating');
	expect(mail.subject).toBe('Your Norbital code for Example <lab> & coating: 123456');
	expect(mail.text).toContain('for Example <lab> & coating');
	expect(mail.html).toContain('for Example &lt;lab&gt; &amp; coating');
	expect(mail.html).not.toContain('Example <lab>');
	expect(mail.text).toContain('expires in 10 minutes');
	expect(code_mail('123456', 'Lab\r\nNorth').subject).not.toMatch(/[\r\n]/);
});

it('keeps the generic wording when no destination is known', () => {
	expect(code_mail('123456').subject).toBe('Your Norbital code: 123456');
});

it('renders Chinese copy when locale starts with zh (case-insensitively) and keeps non-zh English identical', () => {
	const zhWithWorkspace = code_mail('654321', 'Example <lab> & coating', 'ZH-CN');
	expect(zhWithWorkspace.subject).toBe('您的 Norbital 验证码（Example <lab> & coating）：654321');
	expect(zhWithWorkspace.text).toBe(
		'您在 Example <lab> & coating 的验证码为：654321。10 分钟内有效。如果您未请求此验证码，请忽略此邮件。'
	);
	expect(zhWithWorkspace.html).toContain('<html lang="zh">');
	expect(zhWithWorkspace.html).toContain('您在 Example &lt;lab&gt; &amp; coating 的验证码为：');
	expect(zhWithWorkspace.html).toContain('10 分钟内有效。如果您未请求此验证码，请忽略此邮件。');

	const zhPlain = code_mail('654321', undefined, 'zh');
	expect(zhPlain.subject).toBe('您的 Norbital 验证码：654321');
	expect(zhPlain.text).toBe(
		'您的验证码为：654321。10 分钟内有效。如果您未请求此验证码，请忽略此邮件。'
	);
	expect(zhPlain.html).toContain('您的验证码为：');

	expect(code_mail('123456', 'acme', 'en')).toEqual(code_mail('123456', 'acme'));
	expect(code_mail('123456', 'acme', 'ja')).toEqual(code_mail('123456', 'acme'));
});
