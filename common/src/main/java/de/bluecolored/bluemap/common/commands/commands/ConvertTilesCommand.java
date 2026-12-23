/*
 * This file is part of BlueMap, licensed under the MIT License (MIT).
 *
 * Copyright (c) Blue (Lukas Rieger) <https://bluecolored.de>
 * Copyright (c) contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
package de.bluecolored.bluemap.common.commands.commands;

import de.bluecolored.bluecommands.annotations.Argument;
import de.bluecolored.bluecommands.annotations.Command;
import de.bluecolored.bluecommands.annotations.Permission;
import de.bluecolored.bluemap.common.plugin.Plugin;
import de.bluecolored.bluemap.common.rendermanager.MapConvertTilesTask;
import de.bluecolored.bluemap.common.serverinterface.CommandSource;
import de.bluecolored.bluemap.core.map.BmMap;
import lombok.RequiredArgsConstructor;

import static de.bluecolored.bluemap.common.commands.TextFormat.*;

@RequiredArgsConstructor
public class ConvertTilesCommand {

    private final Plugin plugin;

    @Command("convert-tiles <map>")
    @Permission("bluemap.convert-tiles")
    public boolean convertTiles(CommandSource source, @Argument("map") BmMap map) {
        // the option also makes sure that the webapp can read version 2 tiles
        if (!map.getMapSettings().isHiresFormatV2()) {
            source.sendMessage(format("Set % in the config of map % and reload BlueMap first",
                    "hires-format-v2: true",
                    formatMap(map).color(HIGHLIGHT_COLOR)
            ).color(NEGATIVE_COLOR));
            return false;
        }

        if (!plugin.getRenderManager().scheduleRenderTask(new MapConvertTilesTask(map))) {
            source.sendMessage(format("The tiles of map % are already scheduled to be converted",
                    formatMap(map).color(HIGHLIGHT_COLOR)
            ).color(INFO_COLOR));
            return false;
        }

        source.sendMessage(lines(
                format("Scheduled a new task to convert the tiles of map %",
                        formatMap(map).color(HIGHLIGHT_COLOR)
                ).color(POSITIVE_COLOR),
                format("Use % to see the progress",
                        command("/bluemap").color(HIGHLIGHT_COLOR)
                ).color(BASE_COLOR)
        ));
        return true;
    }

}
