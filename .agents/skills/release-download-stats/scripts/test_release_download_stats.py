import unittest
from types import SimpleNamespace
from unittest.mock import patch

import release_download_stats as stats


class ReleaseDownloadStatsTest(unittest.TestCase):
    def test_only_versioned_dmgs_contribute_to_versioned_totals(self):
        # Across architectures and versions, counts and bytes follow the asset name.
        for version in ("1.6.8", "1.7.0-beta.1"):
            for arch, alias in (("x64", "PwrAgent.dmg"), ("arm64", "PwrAgent-arm64.dmg")):
                with self.subTest(version=version, arch=arch):
                    rows = stats.collect_assets([{
                        "tag_name": f"v{version}",
                        "assets": [
                            {"id": 10, "name": alias, "size": 10, "download_count": 112},
                            {"id": 11, "name": f"PwrAgent-{version}-{arch}.dmg", "size": 20,
                             "download_count": 587},
                        ],
                    }])
                    self.assertEqual(stats.sum_rows(rows, "versioned_dmg")[:2], (587, 11740))
                    self.assertEqual(stats.sum_rows(rows, "stable_dmg")[:2], (112, 1120))
                    summary = stats.release_summary(rows)[0]
                    self.assertEqual(summary["versioned_dmg_downloads"], 587)
                    self.assertEqual(summary["total_dmg_downloads"], 699)

    @patch("release_download_stats.shutil.which", return_value="/usr/bin/gh")
    @patch("release_download_stats.subprocess.run")
    def test_reads_every_page_from_gh(self, run, _which):
        def gh(argv, **_kwargs):
            # gh emits adjacent arrays unless called with --slurp.
            output = '[[{"id":1}],[{"id":2}]]' if "--slurp" in argv else '[{"id":1}][{"id":2}]'
            return SimpleNamespace(returncode=0, stdout=output)

        run.side_effect = gh
        self.assertEqual(stats.run_gh("pwrdrvr/PwrAgent"), [{"id": 1}, {"id": 2}])


if __name__ == "__main__":
    unittest.main()
