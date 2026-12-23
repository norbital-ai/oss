// How each kind of mailbox is set up, as data the shell renders.
import type { Provider } from '@norbital-ai/host-api';
import type { ProviderDef, ProviderText } from '../abi.ts';
import type { Method } from './model.ts';

type ProviderSetup = ProviderDef['setup'];
export const t = (en: string, zh: string): ProviderText => ({ en, zh });
const F = {
	address: {
		name: 'address',
		label: t('Email address', '电子邮件地址'),
		hint: t('The mailbox this integration reads and sends as', '此集成读取并以其身份发信的邮箱')
	},
	fromName: {
		name: 'fromName',
		label: t('Sender name', '发件人名称'),
		optional: true,
		hint: t('Shown as the sender, e.g. "Acme Support"', '显示为发件人，例如 “Acme 客服”')
	},
	folder: {
		name: 'folder',
		label: t('Folder to watch', '监视的文件夹'),
		optional: true,
		hint: t('Default INBOX', '默认 INBOX')
	},
	tracking: {
		name: 'tracking',
		label: t('Open tracking', '打开跟踪'),
		optional: true,
		options: [
			{ value: 'off', label: t('Off', '关闭') },
			{ value: 'on', label: t('On', '开启') }
		],
		hint: t(
			'Adds an invisible image to HTML mail; opens are approximate (mail apps prefetch or block images)',
			'在 HTML 邮件中加入不可见图片；打开记录为近似值（邮件应用可能预取或屏蔽图片）'
		)
	},
	quietHours: {
		name: 'quietHours',
		label: t('Presume delivered after (hours)', '视为已送达（小时）'),
		optional: true,
		hint: t(
			'With no bounce in this long, a message counts as delivered. Default 24',
			'在此时长内没有退信，则视为已送达。默认 24'
		)
	},
	clientId: { name: 'clientId', label: t('Client ID', '客户端 ID') },
	clientSecret: { name: 'clientSecret', label: t('Client secret', '客户端密钥'), secret: true }
} satisfies {
	[k: string]: ProviderSetup['fields'] extends readonly (infer F)[] | undefined ? F : never;
};
const COMMON = [F.fromName, F.folder, F.tracking, F.quietHours];
const WATCHED = t(
	"Mail arriving in the watched folder enters this integration; replies are sent through SMTP as this address. Bounce and delay reports landing there update each message's delivery status (spam complaints are not reported over IMAP).",
	'到达所监视文件夹的邮件会进入此集成；回复通过 SMTP 以此地址发出。落入该文件夹的退信和延迟报告会更新每封邮件的送达状态（IMAP 不报告垃圾邮件投诉）。'
);

const PASSWORD: ProviderSetup = {
	kind: 'form',
	steps: [
		{
			text: t(
				"Use the mailbox's IMAP and SMTP server settings (your mail provider or IT team publishes them). Ports 993 (IMAP) and 465 (SMTP) use TLS; 143 and 587 use STARTTLS. Unencrypted connections are refused.",
				'使用邮箱的 IMAP 与 SMTP 服务器设置（由您的邮件服务商或 IT 团队提供）。端口 993（IMAP）和 465（SMTP）使用 TLS；143 和 587 使用 STARTTLS。不接受未加密的连接。'
			)
		},
		{
			text: t(
				'A Google or Microsoft mailbox with two-step verification needs an app password here, or choose its "Sign in" option instead.',
				'启用了两步验证的 Google 或 Microsoft 邮箱需要在此使用应用专用密码，或改用其“登录”选项。'
			)
		},
		{ text: WATCHED }
	],
	fields: [
		F.address,
		{
			name: 'authServer',
			label: t('Authentication server', '身份验证服务器'),
			optional: true,
			hint: t(
				'The name your mail server writes at the start of Authentication-Results, e.g. mx.example.com. Without it, this mailbox trusts no sender to be a member.',
				'您的邮件服务器写在 Authentication-Results 开头的名称，例如 mx.example.com。未填写时，此邮箱不会将任何发件人视为成员。'
			)
		},
		{
			name: 'username',
			label: t('Username', '用户名'),
			optional: true,
			hint: t('Default: the email address', '默认：电子邮件地址')
		},
		{ name: 'password', label: t('Password or app password', '密码或应用专用密码'), secret: true },
		{ name: 'imapHost', label: t('IMAP server', 'IMAP 服务器'), hint: 'imap.example.com' },
		{
			name: 'imapPort',
			label: t('IMAP port', 'IMAP 端口'),
			optional: true,
			hint: t('Default 993', '默认 993')
		},
		{ name: 'smtpHost', label: t('SMTP server', 'SMTP 服务器'), hint: 'smtp.example.com' },
		{
			name: 'smtpPort',
			label: t('SMTP port', 'SMTP 端口'),
			optional: true,
			hint: t('Default 587', '默认 587')
		},
		...COMMON
	]
};

const MICROSOFT = {
	kind: 'form',
	steps: [
		{
			text: t(
				'In the Microsoft Entra admin center, open App registrations → New registration (accounts in this organizational directory). Add a Web platform redirect URI, exactly:',
				'在 Microsoft Entra 管理中心打开“应用注册”→“新注册”（仅此组织目录中的帐户）。添加 Web 平台重定向 URI，须完全一致：'
			),
			href: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
			copy: 'redirect_url'
		},
		{
			text: t(
				'Under API permissions add the delegated Microsoft Graph permissions offline_access, IMAP.AccessAsUser.All and SMTP.Send, then grant admin consent.',
				'在“API 权限”中添加委托的 Microsoft Graph 权限 offline_access、IMAP.AccessAsUser.All 和 SMTP.Send，然后授予管理员同意。'
			)
		},
		{
			text: t(
				"Under Certificates & secrets create a client secret. Paste the Directory (tenant) ID, the Application (client) ID and the secret's value below.",
				'在“证书和密码”中创建客户端密码。将目录（租户）ID、应用程序（客户端）ID 和密码的值粘贴到下方。'
			)
		},
		{
			text: t(
				'Authenticated SMTP must be on for the mailbox (Microsoft 365 admin center → the user → Mail → Manage email apps). Then Connect and sign in as the mailbox in the window that opens.',
				'邮箱须启用“经过身份验证的 SMTP”（Microsoft 365 管理中心 → 用户 → 邮件 → 管理电子邮件应用）。然后点击连接，在打开的窗口中以该邮箱登录。'
			)
		},
		{ text: WATCHED }
	],
	fields: [
		F.address,
		{ name: 'tenant', label: t('Directory (tenant) ID', '目录（租户）ID') },
		F.clientId,
		F.clientSecret,
		...COMMON
	]
} as const satisfies ProviderSetup;

/** One click: the host's Google client signs in, and the sign-in names the mailbox. */
const GOOGLE: ProviderSetup = { kind: 'oauth', steps: [] };

const syncSetup = (method: Method): ProviderSetup => {
	if (method === 'google') return GOOGLE;
	const setup = { password: PASSWORD, microsoft: MICROSOFT }[method];
	const fields = (setup.fields ?? [])
		.map((f) =>
			f.name === 'address' ? { ...f, hint: t('The mailbox to synchronize', '要同步的邮箱') } : f
		)
		.filter(
			(f) => !['smtpHost', 'smtpPort', 'fromName', 'tracking', 'quietHours'].includes(f.name)
		);
	const steps = {
		password: [],
		microsoft: [
			MICROSOFT.steps[0],
			{
				text: t(
					'Grant delegated IMAP.AccessAsUser.All and offline_access permissions for this mailbox.',
					'为此邮箱授予委托的 IMAP.AccessAsUser.All 和 offline_access 权限。'
				)
			},
			MICROSOFT.steps[2],
			{
				text: t(
					'Connect and sign in as the mailbox in the window that opens.',
					'点击连接，在打开的窗口中以该邮箱登录。'
				)
			}
		]
	}[method];
	return {
		...setup,
		fields,
		steps: [
			...steps,
			{
				text: t(
					'Messages in the selected folder sync into this workspace. This connection does not send email.',
					'所选文件夹中的邮件会同步到此工作区。此连接不会发送邮件。'
				)
			}
		]
	};
};

export const METHODS = {
	google: {
		id: 'google',
		name: 'Gmail',
		icon: 'logos:google-gmail',
		label: t(
			'Google Workspace or Gmail (sign in with Google)',
			'Google Workspace 或 Gmail（使用 Google 登录）'
		),
		personalLabel: t(
			'Google Workspace or Gmail (sign in with Google)',
			'Google Workspace 或 Gmail（使用 Google 登录）'
		),
		setup: GOOGLE,
		signIn: 'Sign in with Google'
	},
	password: {
		id: 'imap',
		name: t('Email', '电子邮件'),
		icon: 'lucide:mail',
		label: t('Mail server (IMAP + SMTP, password)', '邮件服务器（IMAP + SMTP，密码）'),
		personalLabel: t('Mail server (IMAP, password)', '邮件服务器（IMAP，密码）'),
		setup: PASSWORD,
		signIn: 'Sign in'
	},
	microsoft: {
		id: 'microsoft',
		name: 'Microsoft Outlook',
		icon: 'logos:microsoft-icon',
		label: t('Microsoft 365 (sign in with Microsoft)', 'Microsoft 365（使用 Microsoft 登录）'),
		personalLabel: t(
			'Microsoft 365 (sign in with Microsoft)',
			'Microsoft 365（使用 Microsoft 登录）'
		),
		setup: MICROSOFT,
		signIn: 'Sign in with Microsoft'
	}
} as const;

/** A mailbox a person syncs for themself asks for less than one a team sends from. */
export const mailbox_description =
	(method: Method): NonNullable<Provider['describe']> =>
	({ personal }) => ({
		label: personal ? METHODS[method].personalLabel : METHODS[method].label,
		setup: personal ? syncSetup(method) : METHODS[method].setup
	});
