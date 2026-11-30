import unittest

from app.cd.burn import BLOCK_BYTES, _parse_media
from app.cd.data_disc import _natural_key


class CdMediaParsingTests(unittest.TestCase):
    def test_blank_dvd_keeps_block_capacity(self):
        info = _parse_media(
            "Media current: DVD+R\n"
            "Media status : is blank\n"
            "Media blocks : 0 readable, 2295104 writable, 2295104 overall\n"
        )
        self.assertTrue(info["is_blank"])
        self.assertTrue(info["writable"])
        self.assertEqual(info["writable_blocks"], 2295104)
        self.assertEqual(info["capacity_bytes"], 2295104 * BLOCK_BYTES)

    def test_blank_bd_keeps_block_capacity(self):
        info = _parse_media(
            "Media current: BD-R\n"
            "Media status : is blank\n"
            "Media blocks : 0 readable, 12219392 writable, 12219392 overall\n"
        )
        self.assertEqual(info["capacity_bytes"], 12219392 * BLOCK_BYTES)

    def test_natural_sort_handles_mixed_text_and_numbers(self):
        names = ["track 10", "track 2", "Apple", "02 - Song", "zzz", "1"]
        ordered = sorted(names, key=_natural_key)
        self.assertLess(ordered.index("track 2"), ordered.index("track 10"))
        self.assertEqual(set(ordered), set(names))


if __name__ == "__main__":
    unittest.main()
