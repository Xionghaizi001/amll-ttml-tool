import { Button, Flex, Heading, Link, Text } from "@radix-ui/themes";
import { useTranslation } from "react-i18next";
import originalAuthorAvatar from "$/assets/about/amll-dev.png";
import maintainerAvatar from "$/assets/about/Xionghaizi001.png";
import styles from "./about.module.css";

const buildTime = import.meta.env.VITE_BUILD_TIME || "本地构建";
const buildCommit = import.meta.env.VITE_BUILD_COMMIT || "unknown";
const buildBranch = import.meta.env.VITE_BUILD_BRANCH || "local";
const repository = "https://github.com/Xionghaizi001/amll-ttml-tool";

export const SettingsAboutTab = () => {
	const { t } = useTranslation();

	return (
		<div className={styles.about}>
			<Flex direction="column" gap="1">
				<Heading size="4">
					{t("aboutModal.appName", "Apple Music-like lyrics TTML Tools")}
				</Heading>
				<Text as="div" size="2" color="gray">
					{t(
						"aboutModal.description",
						"一个用于 Apple Music-like lyrics 生态的逐词歌词 TTML 编辑和时间轴工具",
					)}
				</Text>
			</Flex>

			<section
				className={styles.infoCard}
				aria-label={t("aboutModal.buildInfo", "构建信息")}
			>
				<Text as="div" size="2">
					{t("aboutModal.buildDate", "构建日期：{date}（当前分支：{branch}）", {
						date: buildTime,
						branch: buildBranch,
					})}
				</Text>
				<Text as="div" size="2">
					{t("aboutModal.gitCommit", "Git 提交：{commit}", {
						commit:
							buildCommit === "unknown" ? (
								t("aboutModal.unknown", "unknown")
							) : (
								<Link
									href={`${repository}/commit/${buildCommit}`}
									target="_blank"
									rel="noreferrer"
								>
									{buildCommit.slice(0, 7)}
								</Link>
							),
					})}
				</Text>
			</section>

			<section className={styles.creditCard}>
				<Heading size="3">{t("aboutModal.acknowledgements", "致谢")}</Heading>
				<div className={styles.credit}>
					<a
						className={styles.avatarLink}
						href="https://github.com/amll-dev"
						target="_blank"
						rel="noreferrer"
						aria-label={t("aboutModal.originalAuthors", "原作者及协作者")}
					>
						<img className={styles.avatar} src={originalAuthorAvatar} alt="" />
					</a>
					<Text as="div" size="2">
						{t("aboutModal.originalAuthors", "原作者及协作者")}
						<br />
						<Link
							href="https://github.com/amll-dev/amll-ttml-tool"
							target="_blank"
							rel="noreferrer"
						>
							{t("aboutModal.upstreamRepository", "原版 · 上游仓库")}
						</Link>
					</Text>
				</div>
				<div className={styles.credit}>
					<a
						className={styles.avatarLink}
						href="https://github.com/Xionghaizi001"
						target="_blank"
						rel="noreferrer"
						aria-label={t("aboutModal.maintainer", "当前版本维护者")}
					>
						<img className={styles.avatar} src={maintainerAvatar} alt="" />
					</a>
					<Text as="div" size="2">
						{t("aboutModal.maintainer", "当前版本由 Xionghaizi001 维护")}
					</Text>
				</div>
			</section>

			<Button asChild variant="outline" className={styles.updateButton}>
				<a
					href={`${repository}/releases/tag/${encodeURIComponent(buildBranch)}-release`}
					target="_blank"
					rel="noreferrer"
				>
					{t("aboutModal.checkUpdate", "检查更新")}
				</a>
			</Button>
		</div>
	);
};
